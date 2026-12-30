package version

import (
	"runtime"
	"strings"
	"testing"
)

func TestCurrentDefaultsAndFormatting(t *testing.T) {
	origVer, origChan, origCommit, origBuild := Version, Channel, Commit, BuildTime
	t.Cleanup(func() {
		Version, Channel, Commit, BuildTime = origVer, origChan, origCommit, origBuild
	})

	info := Current()
	if info.Version != "dev-local" {
		t.Fatalf("default Version = %q, want dev-local", info.Version)
	}
	if info.Channel != "local" {
		t.Fatalf("default Channel = %q, want local", info.Channel)
	}
	if info.OS != runtime.GOOS || info.Arch != runtime.GOARCH {
		t.Fatalf("platform = %s/%s, want %s/%s", info.OS, info.Arch, runtime.GOOS, runtime.GOARCH)
	}
	if info.ShortCommit != "" {
		t.Fatalf("default ShortCommit = %q, want empty", info.ShortCommit)
	}
	if got := info.String(); !strings.Contains(got, "dev-local") || !strings.Contains(got, "channel=local") || !strings.Contains(got, runtime.GOOS+"/"+runtime.GOARCH) {
		t.Fatalf("unexpected default String(): %q", got)
	}

	Version = "v0.2.0"
	Channel = "release"
	Commit = "5026a8b91234567890abcdef1234567890abcdef"
	BuildTime = "2026-12-14T12:00:00Z"

	injected := Current()
	if injected.ShortCommit != "5026a8b" {
		t.Fatalf("ShortCommit = %q, want 5026a8b", injected.ShortCommit)
	}
	str := injected.String()
	for _, want := range []string{"v0.2.0", "channel=release", "commit=5026a8b", "built=2026-12-14T12:00:00Z", runtime.GOOS + "/" + runtime.GOARCH} {
		if !strings.Contains(str, want) {
			t.Fatalf("String() = %q, missing %q", str, want)
		}
	}
}

func TestCompareSemVerAndIsNewerRelease(t *testing.T) {
	cases := []struct {
		a, b    string
		wantCmp int
		wantOK  bool
	}{
		{"v0.1.0", "v0.2.0", -1, true},
		{"0.1.0", "v0.1.0", 0, true},
		{"v0.10.0", "v0.2.0", 1, true},
		{"v1.0.0", "v0.99.99", 1, true},
		{"v0.1.2", "v0.1.10", -1, true},
		{"v0.1", "v0.1.0", 0, false},
		{"dev-local", "v0.1.0", 0, false},
		{"v0.1.0-rc1", "v0.1.0", 0, false},
		{"v-1.0.0", "v0.1.0", 0, false},
		{"v+1.0.0", "v0.1.0", 0, false},
		{"", "v0.1.0", 0, false},
	}
	for _, tc := range cases {
		cmp, ok := CompareSemVer(tc.a, tc.b)
		if cmp != tc.wantCmp || ok != tc.wantOK {
			t.Fatalf("CompareSemVer(%q, %q) = (%d, %v), want (%d, %v)", tc.a, tc.b, cmp, ok, tc.wantCmp, tc.wantOK)
		}
	}

	if !IsNewerRelease("v0.1.0", "v0.2.0") {
		t.Fatal("expected v0.2.0 > v0.1.0")
	}
	if IsNewerRelease("v0.2.0", "v0.2.0") {
		t.Fatal("same version should not be newer")
	}
	if IsNewerRelease("v0.3.0", "v0.2.0") {
		t.Fatal("older candidate should not be newer")
	}
	if IsNewerRelease("dev-local", "v0.2.0") {
		t.Fatal("non-semver current should return false for IsNewerRelease")
	}
}

func TestNeedsUpdate(t *testing.T) {
	curRel := Info{Version: "v0.1.0", Channel: "release", Commit: "aaaa1111"}
	if !NeedsUpdate(curRel, "release", "v0.2.0", "bbbb2222") {
		t.Fatal("expected newer semver release to need update")
	}
	if NeedsUpdate(curRel, "release", "v0.1.0", "aaaa1111") {
		t.Fatal("same release should not need update")
	}
	if NeedsUpdate(curRel, "release", "v0.0.9", "00001111") {
		t.Fatal("older release on same channel should not need update")
	}
	if !NeedsUpdate(curRel, "dev", "dev-20261214-cccc333", "cccc3333") {
		t.Fatal("switching from release to dev with different commit must allow update")
	}
	if !NeedsUpdate(curRel, "dev", "dev-20261214-aaaa111", "aaaa1111") {
		t.Fatal("switching from release to dev even with same commit must allow channel switch")
	}

	curDev := Info{Version: "dev-20261214-cccc333", Channel: "dev", Commit: "cccc3333"}
	if NeedsUpdate(curDev, "dev", "dev-20261214-cccc333", "cccc3333") {
		t.Fatal("same dev commit should not need update")
	}
	if !NeedsUpdate(curDev, "dev", "dev-20261214-dddd444", "dddd4444") {
		t.Fatal("newer dev commit should need update")
	}
	if !NeedsUpdate(curDev, "release", "v0.2.0", "bbbb2222") {
		t.Fatal("switching from dev to release must allow update")
	}

	// Dev fallback to version comparison when commits are missing.
	curDevNoCommit := Info{Version: "dev-20261214-cccc333", Channel: "dev"}
	if NeedsUpdate(curDevNoCommit, "dev", "dev-20261214-cccc333", "") {
		t.Fatal("same dev version without commits should not need update")
	}
	if !NeedsUpdate(curDevNoCommit, "dev", "dev-20261214-dddd444", "") {
		t.Fatal("different dev version without commits should need update")
	}
	if !NeedsUpdate(curDevNoCommit, "dev", "dev-20261214-cccc333", "cccc3333") {
		t.Fatal("target commit present while current commit missing should need update")
	}

	// Local build switching to release or dev must update.
	curLocal := Info{Version: "dev-local", Channel: "local"}
	if !NeedsUpdate(curLocal, "release", "v0.1.0", "aaaa1111") {
		t.Fatal("local build switching to release must allow update")
	}
	if !NeedsUpdate(curLocal, "dev", "dev-20261214-cccc333", "cccc3333") {
		t.Fatal("local build switching to dev must allow update")
	}

	// Non-semver version on release channel falls back to version equality.
	curRelNonSemVer := Info{Version: "custom-build", Channel: "release"}
	if !NeedsUpdate(curRelNonSemVer, "release", "v0.1.0", "aaaa1111") {
		t.Fatal("non-semver release should update to semver release")
	}
	if NeedsUpdate(curRelNonSemVer, "release", "custom-build", "") {
		t.Fatal("identical non-semver release version should not need update")
	}

	// Empty target should never trigger update.
	if NeedsUpdate(curLocal, "release", "", "") {
		t.Fatal("empty target version and commit should not need update")
	}
}

func TestNeedsUpdateAtCrossChannelDevVsRelease(t *testing.T) {
	// 1. Dev build with RFC3339 BuildTime ahead of release -> false (no false yellow dot).
	devAhead := Info{
		Version:   "dev-20261230-96d774b",
		Channel:   "dev",
		Commit:    "96d774b1234567890abcdef",
		BuildTime: "2026-12-30T12:00:00Z",
	}
	if NeedsUpdateAt(devAhead, "release", "v0.1.0", "a9e7199abcdef0123456789", "2026-12-30T08:00:00Z") {
		t.Fatal("dev build ahead of release by BuildTime must NOT report UpdateAvailable")
	}
	if NeedsUpdateAt(devAhead, "release", "v0.1.0", "a9e7199abcdef0123456789", "2026-12-30T12:00:00Z") {
		t.Fatal("dev build with equal BuildTime must NOT report UpdateAvailable")
	}

	// 2. Dev build behind a genuinely newer release by BuildTime -> true.
	if !NeedsUpdateAt(devAhead, "release", "v0.1.1", "ff001122334455667788990", "2026-12-30T18:00:00Z") {
		t.Fatal("dev build behind newer release by BuildTime MUST report UpdateAvailable")
	}

	// 3. Dev build matching the release commit (exact or short/full prefix) -> false even if BuildTime is later.
	if NeedsUpdateAt(devAhead, "release", "v0.1.1", "96d774b", "2026-12-31T00:00:00Z") {
		t.Fatal("dev build with matching commit prefix must NOT report UpdateAvailable")
	}
	if NeedsUpdateAt(devAhead, "dev", "dev-20261230-96d774b", "96d774b", "2026-12-30T12:00:00Z") {
		t.Fatal("same dev commit (short vs full SHA) must NOT report UpdateAvailable")
	}

	// 4. Connected agent without BuildTime falls back to dev-YYYYMMDD date comparison.
	devAgentNoBT := Info{
		Version: "dev-20261230-96d774b",
		Channel: "dev",
		Commit:  "96d774b",
	}
	if NeedsUpdateAt(devAgentNoBT, "release", "v0.1.0", "a9e7199", "2026-12-29T23:00:00Z") {
		t.Fatal("dev agent dated ahead of release must NOT report UpdateAvailable")
	}
	if NeedsUpdateAt(devAgentNoBT, "release", "v0.1.0", "a9e7199", "2026-12-30T08:00:00Z") {
		t.Fatal("dev agent dated on same calendar day as older release must NOT report UpdateAvailable")
	}
	if !NeedsUpdateAt(devAgentNoBT, "release", "v0.1.1", "ff00112", "2026-12-31T01:00:00Z") {
		t.Fatal("dev agent dated behind newer release MUST report UpdateAvailable")
	}

	// 5. Same-channel release -> newer release and dev -> newer dev remain true.
	relOld := Info{Version: "v0.1.0", Channel: "release", Commit: "a9e7199"}
	if !NeedsUpdateAt(relOld, "release", "v0.1.1", "ff00112", "2026-12-31T01:00:00Z") {
		t.Fatal("older release must update to newer release")
	}
	if !NeedsUpdateAt(devAgentNoBT, "dev", "dev-20261231-ff00112", "ff00112", "2026-12-31T01:00:00Z") {
		t.Fatal("older dev must update to newer dev")
	}
}
