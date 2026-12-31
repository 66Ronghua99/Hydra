package files

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestWave1A_HeuristicSearchPruningAndGitLsFilesFastPath(t *testing.T) {
	// 1. Non-git heuristic recursive pruning: skips dist/build/target/__pycache__/coverage/.turbo by default,
	//    but descends when the query explicitly names the pruned directory.
	root := t.TempDir()
	proj := filepath.Join(root, "plain-proj")
	for _, d := range []string{
		"src/credentials",
		"dist",
		"build",
		"target/debug",
		"__pycache__",
		"coverage",
		".turbo",
		".aws",
	} {
		if err := os.MkdirAll(filepath.Join(proj, d), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	for rel, body := range map[string]string{
		"src/credentials/oauth.ts": "export const ok = true;",
		".env.example":             "PORT=8080\n",
		".env.local":               "SECRET=1\n",
		".aws/credentials":         "aws_secret=1\n",
		"dist/bundle.js":           "console.log(1);",
		"build/out.js":             "console.log(2);",
		"target/debug/app.d":       "dep",
		"__pycache__/mod.pyc":      "py",
		"coverage/lcov.info":       "cov",
		".turbo/cache.json":        "{}",
	} {
		if err := os.WriteFile(filepath.Join(proj, rel), []byte(body), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	svc := newTestService(t, root)
	all, rpcErr := svc.SearchFiles(proj, "", 50)
	if rpcErr != nil {
		t.Fatalf("SearchFiles empty: %+v", rpcErr)
	}
	paths := make(map[string]bool)
	for _, e := range all.Entries {
		paths[e.Path] = true
	}
	if !paths["src/credentials/oauth.ts"] || !paths[".env.example"] {
		t.Fatalf("expected src/credentials/oauth.ts and .env.example present, got %+v", all.Entries)
	}
	for _, prunedOrSecret := range []string{
		"dist/bundle.js",
		"build/out.js",
		"target/debug/app.d",
		"__pycache__/mod.pyc",
		"coverage/lcov.info",
		".turbo/cache.json",
		".env.local",
		".aws/credentials",
	} {
		if paths[prunedOrSecret] {
			t.Fatalf("expected %q pruned/blocked in default search, got %+v", prunedOrSecret, all.Entries)
		}
	}

	// Explicitly naming "dist" in query allows descending into dist/ while still blocking secrets.
	distRes, rpcErr := svc.SearchFiles(proj, "dist/bundle", 20)
	if rpcErr != nil {
		t.Fatalf("SearchFiles explicit dist: %+v", rpcErr)
	}
	if len(distRes.Entries) != 1 || distRes.Entries[0].Path != "dist/bundle.js" {
		t.Fatalf("expected dist/bundle.js when query names dist, got %+v", distRes.Entries)
	}

	// 2. Git ls-files fast-path respects .gitignore and still blocks secrets/escapes.
	if _, err := exec.LookPath("git"); err != nil {
		return
	}
	gitProj := filepath.Join(root, "git-repo")
	if err := os.MkdirAll(filepath.Join(gitProj, "src"), 0o755); err != nil {
		t.Fatalf("mkdir git-repo: %v", err)
	}
	runGit := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = gitProj
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}
	runGit("init")
	runGit("config", "user.email", "test@example.com")
	runGit("config", "user.name", "Test")
	_ = os.WriteFile(filepath.Join(gitProj, ".gitignore"), []byte("ignored_dir/\n*.log\n"), 0o644)
	_ = os.MkdirAll(filepath.Join(gitProj, "ignored_dir"), 0o755)
	_ = os.WriteFile(filepath.Join(gitProj, "ignored_dir", "skip.ts"), []byte("skip"), 0o644)
	_ = os.WriteFile(filepath.Join(gitProj, "debug.log"), []byte("log"), 0o644)
	_ = os.WriteFile(filepath.Join(gitProj, "src", "main.go"), []byte("package main\n"), 0o644)
	_ = os.WriteFile(filepath.Join(gitProj, ".env"), []byte("SECRET=1\n"), 0o600)
	runGit("add", ".gitignore", "src/main.go")
	runGit("commit", "-m", "init")

	gitRes, rpcErr := svc.SearchFiles(gitProj, "", 50)
	if rpcErr != nil {
		t.Fatalf("SearchFiles git: %+v", rpcErr)
	}
	gitPaths := make(map[string]bool)
	for _, e := range gitRes.Entries {
		gitPaths[e.Path] = true
	}
	if !gitPaths["src/main.go"] {
		t.Fatalf("expected src/main.go in git search, got %+v", gitRes.Entries)
	}
	if gitPaths["ignored_dir/skip.ts"] || gitPaths["debug.log"] || gitPaths[".env"] {
		t.Fatalf("git search leaked ignored or secret files: %+v", gitRes.Entries)
	}
}

func TestWave1A_MonorepoSubdirGitDiffAndSingleFilePath(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}
	root := t.TempDir()
	mono := filepath.Join(root, "monorepo")
	pkgWeb := filepath.Join(mono, "packages", "web")
	pkgAPI := filepath.Join(mono, "packages", "api")
	for _, d := range []string{pkgWeb, pkgAPI} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}
	runGit := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = mono
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}
	runGit("init")
	runGit("config", "user.email", "test@example.com")
	runGit("config", "user.name", "Test")

	_ = os.WriteFile(filepath.Join(pkgWeb, "index.ts"), []byte("export const a = 1;\n"), 0o644)
	_ = os.WriteFile(filepath.Join(pkgWeb, "other.ts"), []byte("export const b = 1;\n"), 0o644)
	_ = os.WriteFile(filepath.Join(pkgAPI, "server.go"), []byte("package api\n"), 0o644)
	runGit("add", ".")
	runGit("commit", "-m", "init")

	_ = os.WriteFile(filepath.Join(pkgWeb, "index.ts"), []byte("export const a = 2;\n"), 0o644)
	_ = os.WriteFile(filepath.Join(pkgWeb, "other.ts"), []byte("export const b = 2;\n"), 0o644)
	_ = os.WriteFile(filepath.Join(pkgAPI, "server.go"), []byte("package api\n// changed\n"), 0o644)

	svc := newTestService(t, root)

	// 1. Subdir diff succeeds and scopes strictly to packages/web (excludes packages/api).
	webDiff, rpcErr := svc.GitDiff(context.Background(), pkgWeb)
	if rpcErr != nil {
		t.Fatalf("GitDiff(pkgWeb): %+v", rpcErr)
	}
	if !strings.Contains(webDiff.UnifiedDiff, "export const a = 2;") || !strings.Contains(webDiff.UnifiedDiff, "export const b = 2;") {
		t.Fatalf("expected both web files in subdir diff, got %+v", webDiff)
	}
	if strings.Contains(webDiff.UnifiedDiff, "server.go") || strings.Contains(webDiff.StatusShort, "server.go") {
		t.Fatalf("subdir diff leaked sibling packages/api changes: %+v", webDiff)
	}

	// 2. Single-file path filter returns ONLY index.ts.
	singleDiff, rpcErr := svc.GitDiffPath(context.Background(), pkgWeb, "index.ts")
	if rpcErr != nil {
		t.Fatalf("GitDiffPath(pkgWeb, index.ts): %+v", rpcErr)
	}
	if !strings.Contains(singleDiff.UnifiedDiff, "export const a = 2;") {
		t.Fatalf("expected index.ts diff, got %+v", singleDiff)
	}
	if strings.Contains(singleDiff.UnifiedDiff, "other.ts") {
		t.Fatalf("single-file diff leaked other.ts: %+v", singleDiff)
	}

	// 3. Pathspec magic, traversal, and secret paths are strictly blocked.
	for _, bad := range []string{"../api/server.go", ":(top)packages/api/server.go", ".env", ".git/config"} {
		if _, err := svc.GitDiffPath(context.Background(), pkgWeb, bad); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN for GitDiffPath(%q), got %+v", bad, err)
		}
	}

	// 4. If allowed_roots ONLY includes pkgWeb, parent .git outside allowed_roots is still blocked.
	restrictedSvc := newTestService(t, pkgWeb)
	if _, err := restrictedSvc.GitDiff(context.Background(), pkgWeb); err == nil {
		t.Fatalf("expected restricted allowed_roots=[pkgWeb] to reject parent repo outside allowed_roots")
	}
}

func TestWave1A_RecursiveMkdir4MiBTextIsSymlinkAndSafeDownload(t *testing.T) {
	svc, _, proj := newTestWritableFileService(t, config.ModeControl)

	// 1. Recursive mkdir -p creates nested directories in one call, while blocking symlinks and .git.
	mkResp, rpcErr := svc.Mkdir(protocol.FileMkdirRequest{
		ProjectPath: proj,
		Path:        "a/b/c/deep",
	})
	if rpcErr != nil || mkResp.Path != "a/b/c/deep" {
		t.Fatalf("recursive Mkdir failed: resp=%+v err=%+v", mkResp, rpcErr)
	}
	if info, err := os.Stat(filepath.Join(proj, "a", "b", "c", "deep")); err != nil || !info.IsDir() {
		t.Fatalf("expected nested dir created on disk, err=%v", err)
	}
	if _, dupErr := svc.Mkdir(protocol.FileMkdirRequest{ProjectPath: proj, Path: "a/b/c/deep"}); dupErr == nil || dupErr.Code != protocol.ErrConflict {
		t.Fatalf("expected ERR_CONFLICT on existing leaf dir, got %+v", dupErr)
	}
	// Symlink intermediate directory blocked.
	_ = os.Symlink(filepath.Join(proj, "a"), filepath.Join(proj, "sym_a"))
	if _, symErr := svc.Mkdir(protocol.FileMkdirRequest{ProjectPath: proj, Path: "sym_a/nested/dir"}); symErr == nil || symErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN for mkdir through symlink, got %+v", symErr)
	}

	// 2. 4 MiB text read/write cap (> old 1 MiB limit succeeds).
	twoMiB := strings.Repeat("h", 2<<20)
	cr, rpcErr := svc.CreateFile(protocol.FileCreateRequest{
		ProjectPath: proj,
		Path:        "large.txt",
		Content:     twoMiB,
	})
	if rpcErr != nil || cr.SizeBytes != 2<<20 {
		t.Fatalf("CreateFile 2 MiB failed: resp=%+v err=%+v", cr, rpcErr)
	}
	rd, isSym, rpcErr := svc.ReadFileWithMeta(proj, "large.txt")
	if rpcErr != nil || rd.Truncated || len(rd.Content) != 2<<20 || isSym {
		t.Fatalf("ReadFileWithMeta 2 MiB failed: trunc=%v len=%d isSym=%v err=%+v", rd.Truncated, len(rd.Content), isSym, rpcErr)
	}

	// 3. Controlled internal symlink reports is_symlink=true.
	if err := os.Symlink(filepath.Join(proj, "large.txt"), filepath.Join(proj, "link_large.txt")); err != nil {
		t.Fatalf("symlink link_large.txt: %v", err)
	}
	symRd, isSymLink, rpcErr := svc.ReadFileWithMeta(proj, "link_large.txt")
	if rpcErr != nil || !isSymLink || symRd.Size != 2<<20 {
		t.Fatalf("expected internal symlink read to succeed with isSymlink=true, got isSym=%v err=%+v", isSymLink, rpcErr)
	}

	// 4. Safe attachment download allows non-previewable non-secret binaries (.zip, .csv),
	//    while preview mode (download=false) keeps strict 8-format MIME allowlist and secrets stay blocked.
	zipBytes := append([]byte{'P', 'K', 0x03, 0x04}, bytes.Repeat([]byte{0x42}, 64)...)
	if err := os.WriteFile(filepath.Join(proj, "archive.zip"), zipBytes, 0o644); err != nil {
		t.Fatalf("write archive.zip: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, ".env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}

	if _, previewErr := svc.ReadFileRaw(proj, "archive.zip", "", false); previewErr == nil || previewErr.Code != protocol.ErrUnsupportedMedia {
		t.Fatalf("expected preview mode to reject archive.zip with ERR_UNSUPPORTED_MEDIA, got %+v", previewErr)
	}
	dlRes, dlErr := svc.ReadFileRaw(proj, "archive.zip", "", true)
	if dlErr != nil || dlRes.MIMEType != "application/octet-stream" || !bytes.Equal(dlRes.Data, zipBytes) {
		t.Fatalf("expected download mode to serve archive.zip as application/octet-stream, got res=%+v err=%+v", dlRes, dlErr)
	}
	if _, secErr := svc.ReadFileRaw(proj, ".env", "", true); secErr == nil || secErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected download mode to STILL block .env with ERR_PATH_FORBIDDEN, got %+v", secErr)
	}
}
