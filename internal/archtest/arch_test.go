package archtest

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

const (
	modulePrefix               = "github.com/66Ronghua99/Hydra/"
	maxNewProdFileLOC          = 800
	maxAgentClientInternalDeps = 20
)

type goPackage struct {
	ImportPath string   `json:"ImportPath"`
	Imports    []string `json:"Imports"`
}

type layerBoundaryRule struct {
	Name              string
	SourcePrefixes    []string
	ForbiddenPrefixes []string
}

var layerBoundaryRules = []layerBoundaryRule{
	{
		Name:              "taskhub-must-not-import-coworker",
		SourcePrefixes:    []string{"internal/agent/taskhub"},
		ForbiddenPrefixes: []string{"internal/agent/coworker"},
	},
	{
		Name:              "coworker-must-not-import-taskhub",
		SourcePrefixes:    []string{"internal/agent/coworker"},
		ForbiddenPrefixes: []string{"internal/agent/taskhub"},
	},
	{
		Name:              "runtime-and-watcher-must-not-import-taskhub-or-coworker",
		SourcePrefixes:    []string{"internal/agent/runtime", "internal/agent/watcher"},
		ForbiddenPrefixes: []string{"internal/agent/taskhub", "internal/agent/coworker"},
	},
	{
		Name:              "hub-must-not-import-agent",
		SourcePrefixes:    []string{"internal/hub"},
		ForbiddenPrefixes: []string{"internal/agent"},
	},
	{
		Name:              "protocol-must-not-import-agent-or-hub",
		SourcePrefixes:    []string{"internal/protocol"},
		ForbiddenPrefixes: []string{"internal/agent", "internal/hub"},
	},
	{
		Name:              "fspolicy-and-fssec-must-not-import-higher-layers",
		SourcePrefixes:    []string{"internal/agent/fspolicy", "internal/fssec"},
		ForbiddenPrefixes: []string{"internal/agent/files", "internal/agent/coworker", "internal/agent/taskhub", "internal/agent/runtime"},
	},
}

// fileLOCRatchet locks every existing non-test Go file > 800 LOC at its exact
// current line count so large files can only shrink monotonically across Phase 1-2.
// Any newly created non-test Go file MUST be <= 800 LOC.
var fileLOCRatchet = map[string]int{
	"cmd/fake-acp/main.go":                      960,
	"cmd/hydra/coworker.go":                     1563,
	"cmd/hydra/main.go":                         1181,
	"cmd/hydra/setup.go":                        1173,
	"internal/agent/accounts/manager.go":        1316,
	"internal/agent/adapters/opencode/adapter.go": 860,
	"internal/agent/checkpoint/manager.go":      878,
	"internal/agent/client/cli_installer.go":    1522,
	"internal/agent/client/cli_update_check.go": 932,
	"internal/agent/client/rpc_sessions.go":     972,
	"internal/agent/client/tunnel.go":           1128,
	"internal/agent/config/config.go":           881,
	"internal/agent/config/discover.go":         952,
	"internal/agent/coworker/dispatcher.go":     2090,
	"internal/agent/coworker/groups.go":         1216,
	"internal/agent/coworker/preamble.go":       805,
	"internal/agent/coworker/runtime_events.go": 1069,
	"internal/agent/coworker/schedules.go":      810,
	"internal/agent/coworker/setup_session.go":  1028,
	"internal/agent/coworker/store_groups.go":   1094,
	"internal/agent/coworker/store_workrooms.go": 1029,
	"internal/agent/files/service.go":           1933,
	"internal/agent/files/write.go":             811,
	"internal/agent/fspolicy/policy.go":         1567,
	"internal/agent/runtime/acp.go":             5209,
	"internal/agent/runtime/broker/client.go":   909,
	"internal/agent/runtime/broker/server.go":   1766,
	"internal/agent/runtime/claude.go":          1779,
	"internal/agent/runtime/codex.go":           3763,
	"internal/agent/runtime/jsonrpc.go":         1144,
	"internal/agent/runtime/manager.go":         5398,
	"internal/agent/skillsmgr/manager.go":       971,
	"internal/agent/store/state.go":             1451,
	"internal/agent/taskhub/draft.go":           873,
	"internal/agent/taskhub/draft_validate.go":  802,
	"internal/agent/taskhub/manager_runtime.go": 932,
	"internal/agent/taskhub/manager_scheduler.go": 1060,
	"internal/agent/taskhub/store.go":           1305,
	"internal/agent/watcher/manager.go":         823,
	"internal/agent/watcher/prompt_queue.go":    1285,
	"internal/agent/watcher/rewind.go":          1091,
	"internal/agent/watcher/scan.go":            970,
	"internal/agent/watcher/session_rpcs.go":    887,
	"internal/hub/relay/router.go":              2049,
	"internal/hub/security/middleware.go":       862,
	"internal/hub/store/store.go":               815,
	"internal/hub/updater/coordinator.go":       924,
	"internal/hub/updater/manifest.go":          857,
	"internal/protocol/coworker_types.go":       1254,
	"internal/protocol/types.go":                1159,
	"internal/tailscale/tailscale.go":           883,
	"internal/updater/service.go":               892,
	"internal/updater/updater.go":               1608,
}

// legacyActrlAllowlist records existing non-test Go files that still contain
// legacy ACtrls/actrl migration or compatibility identifiers. No newly created
// non-test Go file may introduce legacy actrl/ACtrl identifiers or paths.
var legacyActrlAllowlist = map[string]struct{}{
	"cmd/agent-server/main.go":                   {},
	"cmd/fake-acp/main.go":                       {},
	"cmd/hub/init.go":                            {},
	"cmd/hub/main.go":                            {},
	"cmd/hub/pair_local.go":                      {},
	"cmd/hydra/main.go":                          {},
	"internal/agent/adapters/adapter.go":         {},
	"internal/agent/checkpoint/manager.go":       {},
	"internal/agent/client/project_dir.go":       {},
	"internal/agent/config/config.go":            {},
	"internal/agent/fspolicy/policy.go":          {},
	"internal/agent/runtime/broker/allowlist.go": {},
	"internal/agent/runtime/broker/client.go":    {},
	"internal/agent/runtime/broker/server.go":    {},
	"internal/agent/skillsmgr/manager.go":        {},
	"internal/agent/taskhub/config.go":           {},
	"internal/agent/taskhub/manager.go":          {},
	"internal/agent/taskhub/manager_rehydrate.go": {},
	"internal/agent/taskhub/manager_scheduler.go": {},
	"internal/agent/watcher/rewind.go":           {},
	"internal/agent/watcher/scan.go":             {},
	"internal/crypto/ed25519.go":                 {},
	"internal/hub/auth/handler.go":               {},
	"internal/hub/relay/router.go":               {},
	"internal/hub/updater/manifest.go":           {},
	"internal/protocol/skills_types.go":          {},
	"internal/tailscale/tailscale.go":            {},
	"internal/updater/service.go":                {},
	"internal/updater/updater.go":                {},
}

var legacyActrlPattern = regexp.MustCompile(`(?i)actrl`)

func findRepoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("os.Getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("could not locate go.mod walking up from %s", dir)
		}
		dir = parent
	}
}

func loadGoPackages(t *testing.T, repoRoot string) []goPackage {
	t.Helper()
	cmd := exec.Command("go", "list", "-json", "./internal/...", "./cmd/...")
	cmd.Dir = repoRoot
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("go list -json failed: %v\nstderr: %s", err, stderr.String())
	}

	var pkgs []goPackage
	dec := json.NewDecoder(&stdout)
	for {
		var pkg goPackage
		if err := dec.Decode(&pkg); err != nil {
			if err == io.EOF {
				break
			}
			t.Fatalf("decode go list json: %v", err)
		}
		pkgs = append(pkgs, pkg)
	}
	return pkgs
}

func matchesPackagePrefix(relPkg, prefix string) bool {
	return relPkg == prefix || strings.HasPrefix(relPkg, prefix+"/")
}

func checkLayerBoundaries(pkgs []goPackage, rules []layerBoundaryRule) []string {
	var violations []string
	for _, pkg := range pkgs {
		if !strings.HasPrefix(pkg.ImportPath, modulePrefix) {
			continue
		}
		srcRel := strings.TrimPrefix(pkg.ImportPath, modulePrefix)
		for _, imp := range pkg.Imports {
			if !strings.HasPrefix(imp, modulePrefix) {
				continue
			}
			dstRel := strings.TrimPrefix(imp, modulePrefix)
			for _, rule := range rules {
				srcMatch := false
				for _, sp := range rule.SourcePrefixes {
					if matchesPackagePrefix(srcRel, sp) {
						srcMatch = true
						break
					}
				}
				if !srcMatch {
					continue
				}
				for _, fp := range rule.ForbiddenPrefixes {
					if matchesPackagePrefix(dstRel, fp) {
						violations = append(violations, fmt.Sprintf("[%s] %s MUST NOT import %s", rule.Name, srcRel, dstRel))
					}
				}
			}
		}
	}
	sort.Strings(violations)
	return violations
}

func checkPackageInternalDepCeiling(pkgs []goPackage, targetRel string, maxDeps int) (int, []string, error) {
	targetImport := modulePrefix + targetRel
	for _, pkg := range pkgs {
		if pkg.ImportPath != targetImport {
			continue
		}
		var internalDeps []string
		for _, imp := range pkg.Imports {
			if strings.HasPrefix(imp, modulePrefix) {
				internalDeps = append(internalDeps, strings.TrimPrefix(imp, modulePrefix))
			}
		}
		sort.Strings(internalDeps)
		if len(internalDeps) > maxDeps {
			return len(internalDeps), internalDeps, fmt.Errorf(
				"%s imports %d internal packages (ceiling=%d): %v",
				targetRel, len(internalDeps), maxDeps, internalDeps,
			)
		}
		return len(internalDeps), internalDeps, nil
	}
	return 0, nil, fmt.Errorf("target package %q not found in go list output", targetRel)
}

func walkNonTestGoFiles(repoRoot string) ([]string, error) {
	var files []string
	err := filepath.WalkDir(repoRoot, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			switch d.Name() {
			case ".git", ".hydra", "node_modules", "dist", "target", "vendor":
				return filepath.SkipDir
			}
			return nil
		}
		name := d.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		rel, err := filepath.Rel(repoRoot, path)
		if err != nil {
			return err
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Strings(files)
	return files, nil
}

func countFileLines(path string) (int, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	lines := 0
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		lines++
	}
	if err := sc.Err(); err != nil {
		return 0, err
	}
	return lines, nil
}

func checkFileLOCRatchet(fileLOCs map[string]int, ratchet map[string]int, maxNewLOC int) (violations []string, shrinkHints []string) {
	for rel, loc := range fileLOCs {
		capLOC, grandfathered := ratchet[rel]
		if grandfathered {
			if loc > capLOC {
				violations = append(violations, fmt.Sprintf("%s grew to %d LOC (ratchet cap=%d); split instead of growing mega-file", rel, loc, capLOC))
			} else if loc <= maxNewLOC {
				shrinkHints = append(shrinkHints, fmt.Sprintf("%s shrank to %d LOC (<= %d); consider removing from fileLOCRatchet", rel, loc, maxNewLOC))
			} else if loc < capLOC {
				shrinkHints = append(shrinkHints, fmt.Sprintf("%s shrank from %d to %d LOC; tighten fileLOCRatchet", rel, capLOC, loc))
			}
			continue
		}
		if loc > maxNewLOC {
			violations = append(violations, fmt.Sprintf("%s has %d LOC (limit=%d for new/non-grandfathered production Go files)", rel, loc, maxNewLOC))
		}
	}
	sort.Strings(violations)
	sort.Strings(shrinkHints)
	return violations, shrinkHints
}

func checkLegacyActrlLeaks(fileContents map[string]string, allowlist map[string]struct{}) []string {
	var violations []string
	for rel, content := range fileContents {
		if _, allowed := allowlist[rel]; allowed {
			continue
		}
		if legacyActrlPattern.MatchString(content) {
			violations = append(violations, fmt.Sprintf("%s introduces legacy ACtrls/actrl identifier or path (use Hydra / ~/.hydra exclusively)", rel))
		}
	}
	sort.Strings(violations)
	return violations
}

func TestPackageLayerBoundaries(t *testing.T) {
	repoRoot := findRepoRoot(t)
	pkgs := loadGoPackages(t, repoRoot)

	if violations := checkLayerBoundaries(pkgs, layerBoundaryRules); len(violations) > 0 {
		t.Fatalf("package layer boundary violations:\n  %s", strings.Join(violations, "\n  "))
	}
}

func TestAgentClientInternalDepRatchet(t *testing.T) {
	repoRoot := findRepoRoot(t)
	pkgs := loadGoPackages(t, repoRoot)

	count, _, err := checkPackageInternalDepCeiling(pkgs, "internal/agent/client", maxAgentClientInternalDeps)
	if err != nil {
		t.Fatal(err)
	}
	if count < maxAgentClientInternalDeps {
		t.Logf("internal/agent/client internal deps shrank to %d (ceiling=%d); tighten maxAgentClientInternalDeps", count, maxAgentClientInternalDeps)
	}
}

func TestProductionGoFileLOCRatchet(t *testing.T) {
	repoRoot := findRepoRoot(t)
	files, err := walkNonTestGoFiles(repoRoot)
	if err != nil {
		t.Fatalf("walkNonTestGoFiles: %v", err)
	}
	fileLOCs := make(map[string]int, len(files))
	for _, rel := range files {
		loc, err := countFileLines(filepath.Join(repoRoot, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("countFileLines(%s): %v", rel, err)
		}
		fileLOCs[rel] = loc
	}

	violations, hints := checkFileLOCRatchet(fileLOCs, fileLOCRatchet, maxNewProdFileLOC)
	for _, h := range hints {
		t.Logf("ratchet tighten hint: %s", h)
	}
	if len(violations) > 0 {
		t.Fatalf("Go production file LOC ratchet violations:\n  %s", strings.Join(violations, "\n  "))
	}
}

func TestNoNewLegacyActrlLeaks(t *testing.T) {
	repoRoot := findRepoRoot(t)
	files, err := walkNonTestGoFiles(repoRoot)
	if err != nil {
		t.Fatalf("walkNonTestGoFiles: %v", err)
	}
	contents := make(map[string]string, len(files))
	for _, rel := range files {
		if _, allowed := legacyActrlAllowlist[rel]; allowed {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(repoRoot, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("read %s: %v", rel, err)
		}
		contents[rel] = string(raw)
	}
	if violations := checkLegacyActrlLeaks(contents, legacyActrlAllowlist); len(violations) > 0 {
		t.Fatalf("legacy ACtrls/actrl leak violations:\n  %s", strings.Join(violations, "\n  "))
	}
}

// --- Synthetic Violation Self-Tests (prove every guardrail actually catches regressions) ---

func TestGuardrailCatchesSyntheticLayerViolations(t *testing.T) {
	synthetic := []goPackage{
		{
			ImportPath: modulePrefix + "internal/agent/taskhub",
			Imports:    []string{modulePrefix + "internal/agent/coworker"},
		},
		{
			ImportPath: modulePrefix + "internal/agent/coworker/sub",
			Imports:    []string{modulePrefix + "internal/agent/taskhub"},
		},
		{
			ImportPath: modulePrefix + "internal/agent/runtime",
			Imports:    []string{modulePrefix + "internal/agent/coworker"},
		},
		{
			ImportPath: modulePrefix + "internal/agent/watcher",
			Imports:    []string{modulePrefix + "internal/agent/taskhub/sub"},
		},
		{
			ImportPath: modulePrefix + "internal/hub/relay",
			Imports:    []string{modulePrefix + "internal/agent/files"},
		},
		{
			ImportPath: modulePrefix + "internal/protocol",
			Imports:    []string{modulePrefix + "internal/hub/auth"},
		},
		{
			ImportPath: modulePrefix + "internal/agent/fspolicy",
			Imports:    []string{modulePrefix + "internal/agent/files"},
		},
		{
			ImportPath: modulePrefix + "internal/fssec",
			Imports:    []string{modulePrefix + "internal/agent/runtime"},
		},
	}

	violations := checkLayerBoundaries(synthetic, layerBoundaryRules)
	if len(violations) != len(synthetic) {
		t.Fatalf("expected %d synthetic layer violations, got %d:\n  %s", len(synthetic), len(violations), strings.Join(violations, "\n  "))
	}
}

func TestGuardrailCatchesSyntheticDepCeilingAndLOCAndActrlViolations(t *testing.T) {
	// 1. Agent client internal dep ceiling overflow (21 > 20).
	deps := make([]string, 0, maxAgentClientInternalDeps+1)
	for i := 0; i < maxAgentClientInternalDeps+1; i++ {
		deps = append(deps, fmt.Sprintf("%sinternal/pkg%02d", modulePrefix, i))
	}
	_, _, err := checkPackageInternalDepCeiling([]goPackage{{
		ImportPath: modulePrefix + "internal/agent/client",
		Imports:    deps,
	}}, "internal/agent/client", maxAgentClientInternalDeps)
	if err == nil {
		t.Fatal("expected dep ceiling check to fail when internal imports exceed ceiling")
	}

	// 2. LOC ratchet catches new >800 file and grandfathered +1 growth, while allowing <=800 and shrink.
	ratchet := map[string]int{"internal/legacy/big.go": 1000}
	locViolations, hints := checkFileLOCRatchet(map[string]int{
		"internal/new/ok.go":       800,
		"internal/new/too_big.go":  801,
		"internal/legacy/big.go":   1001,
	}, ratchet, 800)
	if len(locViolations) != 2 {
		t.Fatalf("expected 2 LOC ratchet violations, got %d: %v", len(locViolations), locViolations)
	}
	if len(hints) != 0 {
		t.Fatalf("expected 0 shrink hints, got %v", hints)
	}
	shrinkViolations, shrinkHints := checkFileLOCRatchet(map[string]int{
		"internal/legacy/big.go": 950,
	}, ratchet, 800)
	if len(shrinkViolations) != 0 || len(shrinkHints) != 1 {
		t.Fatalf("expected 0 violations and 1 shrink hint, got violations=%v hints=%v", shrinkViolations, shrinkHints)
	}

	// 3. Legacy actrl check catches new leak and ignores allowlisted files.
	actrlViolations := checkLegacyActrlLeaks(map[string]string{
		"internal/allowed/old.go": "const legacyDir = \".actrl\"",
		"internal/new/clean.go":   "const dir = \".hydra\"",
		"internal/new/leak.go":    "const legacy = \"ACtrls\"",
	}, map[string]struct{}{"internal/allowed/old.go": {}})
	if len(actrlViolations) != 1 || !strings.Contains(actrlViolations[0], "internal/new/leak.go") {
		t.Fatalf("expected 1 legacy actrl violation for internal/new/leak.go, got %v", actrlViolations)
	}
}
