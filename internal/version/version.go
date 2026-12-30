package version

import (
	"fmt"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Build metadata variables overridden via Go -ldflags -X.
var (
	Version   = "dev-local"
	Channel   = "local"
	Commit    = ""
	BuildTime = ""
)

// Info describes the running binary's version and target platform metadata.
type Info struct {
	Version     string `json:"version"`
	Channel     string `json:"channel"`
	Commit      string `json:"commit,omitempty"`
	ShortCommit string `json:"short_commit,omitempty"`
	BuildTime   string `json:"build_time,omitempty"`
	OS          string `json:"os"`
	Arch        string `json:"arch"`
}

// Current returns the build metadata for the current binary.
func Current() Info {
	commit := strings.TrimSpace(Commit)
	short := commit
	if len(short) > 7 {
		short = short[:7]
	}
	return Info{
		Version:     strings.TrimSpace(Version),
		Channel:     strings.TrimSpace(Channel),
		Commit:      commit,
		ShortCommit: short,
		BuildTime:   strings.TrimSpace(BuildTime),
		OS:          runtime.GOOS,
		Arch:        runtime.GOARCH,
	}
}

// String formats version metadata for human-readable CLI output.
func (i Info) String() string {
	ver := strings.TrimSpace(i.Version)
	if ver == "" {
		ver = "unknown"
	}
	parts := []string{ver}
	if ch := strings.TrimSpace(i.Channel); ch != "" {
		parts = append(parts, fmt.Sprintf("channel=%s", ch))
	}
	commit := strings.TrimSpace(i.ShortCommit)
	if commit == "" {
		commit = strings.TrimSpace(i.Commit)
		if len(commit) > 7 {
			commit = commit[:7]
		}
	}
	if commit != "" {
		parts = append(parts, fmt.Sprintf("commit=%s", commit))
	}
	if bt := strings.TrimSpace(i.BuildTime); bt != "" {
		parts = append(parts, fmt.Sprintf("built=%s", bt))
	}
	if i.OS != "" || i.Arch != "" {
		parts = append(parts, fmt.Sprintf("%s/%s", i.OS, i.Arch))
	}
	return strings.Join(parts, " ")
}

func parseSemVer(raw string) ([3]int, bool) {
	var out [3]int
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	parts := strings.Split(s, ".")
	if len(parts) != 3 {
		return out, false
	}
	for idx, p := range parts {
		if p == "" {
			return out, false
		}
		for i := 0; i < len(p); i++ {
			if p[i] < '0' || p[i] > '9' {
				return out, false
			}
		}
		n, err := strconv.Atoi(p)
		if err != nil {
			return out, false
		}
		out[idx] = n
	}
	return out, true
}

// CompareSemVer parses and compares two MAJOR.MINOR.PATCH versions (with optional leading "v").
// It returns (-1, true) if a < b, (0, true) if a == b, (1, true) if a > b, or (0, false) if either is invalid.
func CompareSemVer(a, b string) (int, bool) {
	va, okA := parseSemVer(a)
	vb, okB := parseSemVer(b)
	if !okA || !okB {
		return 0, false
	}
	for i := 0; i < 3; i++ {
		if va[i] < vb[i] {
			return -1, true
		}
		if va[i] > vb[i] {
			return 1, true
		}
	}
	return 0, true
}

// IsNewerRelease returns true when both current and candidate are valid SemVer
// versions and candidate is strictly newer than current.
func IsNewerRelease(current, candidate string) bool {
	cmp, ok := CompareSemVer(current, candidate)
	return ok && cmp < 0
}

func commitsMatch(a, b string) bool {
	ca := strings.ToLower(strings.TrimSpace(a))
	cb := strings.ToLower(strings.TrimSpace(b))
	if ca == "" || cb == "" {
		return false
	}
	if ca == cb {
		return true
	}
	if len(ca) >= 7 && len(cb) >= 7 {
		return strings.HasPrefix(ca, cb) || strings.HasPrefix(cb, ca)
	}
	return false
}

func parseBuildTimestamp(raw string) (time.Time, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC(), true
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UTC(), true
	}
	return time.Time{}, false
}

// parseDevVersionDate extracts the YYYY-MM-DD calendar date from a dev version
// string such as "dev-20261230-96d774b".
func parseDevVersionDate(ver string) (string, bool) {
	s := strings.TrimSpace(ver)
	if !strings.HasPrefix(s, "dev-") {
		return "", false
	}
	rest := strings.TrimPrefix(s, "dev-")
	if len(rest) < 8 {
		return "", false
	}
	ymd := rest[:8]
	if len(rest) > 8 && rest[8] != '-' {
		return "", false
	}
	t, err := time.Parse("20060102", ymd)
	if err != nil {
		return "", false
	}
	return t.UTC().Format("2006-01-02"), true
}

// NeedsUpdate reports whether a node running current should update to the target release/dev build.
func NeedsUpdate(current Info, targetChannel, targetVersion, targetCommit string) bool {
	return NeedsUpdateAt(current, targetChannel, targetVersion, targetCommit, "")
}

// NeedsUpdateAt reports whether a node running current has a newer update available
// on targetChannel, using targetBuiltAt (RFC3339) when comparing cross-channel dev -> release
// builds so a dev build already at or ahead of a release does not falsely advertise an update.
func NeedsUpdateAt(current Info, targetChannel, targetVersion, targetCommit, targetBuiltAt string) bool {
	curChan := strings.TrimSpace(current.Channel)
	tgtChan := strings.TrimSpace(targetChannel)
	curVer := strings.TrimSpace(current.Version)
	tgtVer := strings.TrimSpace(targetVersion)
	curCommit := strings.TrimSpace(current.Commit)
	tgtCommit := strings.TrimSpace(targetCommit)

	if tgtVer == "" && tgtCommit == "" {
		return false
	}

	if curChan == tgtChan {
		switch curChan {
		case "release":
			if cmp, ok := CompareSemVer(curVer, tgtVer); ok {
				return cmp < 0
			}
			if _, curOK := parseSemVer(curVer); !curOK {
				return curVer != tgtVer
			}
			return false
		case "dev":
			if tgtCommit != "" {
				if curCommit == "" {
					return true
				}
				return !commitsMatch(curCommit, tgtCommit)
			}
			return curVer != tgtVer
		default:
			if tgtCommit != "" && curCommit != "" {
				return !commitsMatch(curCommit, tgtCommit)
			}
			return curVer != tgtVer
		}
	}

	// Cross-channel dev -> release: only advertise an update when the target release
	// is genuinely newer than the running dev build (manual downgrade/switch remains
	// selectable via Eligible=true without triggering a false update indicator).
	if curChan == "dev" && tgtChan == "release" {
		if commitsMatch(curCommit, tgtCommit) {
			return false
		}
		if tgtTime, ok := parseBuildTimestamp(targetBuiltAt); ok {
			if curTime, curOK := parseBuildTimestamp(current.BuildTime); curOK {
				return tgtTime.After(curTime)
			}
			if curDate, dateOK := parseDevVersionDate(curVer); dateOK {
				tgtDate := tgtTime.UTC().Format("2006-01-02")
				return tgtDate > curDate
			}
		}
		return true
	}

	// Cross-channel switch (e.g., release -> dev or local -> release/dev).
	return true
}
