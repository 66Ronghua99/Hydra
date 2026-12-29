package agy

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	_ "modernc.org/sqlite"
)

type cachedSummaryDB struct {
	dbStat      adapters.FileStatSnapshot
	walStat     adapters.FileStatSnapshot
	journalStat adapters.FileStatSnapshot
	metas       map[string]summaryMeta
}

type summaryMeta struct {
	Title          string
	ProjectPath    string
	WorkspacePaths []string
	Status         string
	ParentID       string
	NestingDepth   int
	UpdatedAt      int64
}

func (a *Adapter) loadSummaryMetadata(ctx context.Context, rootDir, dbPath string) map[string]summaryMeta {
	if strings.TrimSpace(rootDir) == "" || strings.TrimSpace(dbPath) == "" {
		return nil
	}
	cleanDBPath := filepath.Clean(dbPath)
	// Verify dbPath is a non-symlink regular file confined inside rootDir before handing it to SQLite
	// (prevents symlink escapes outside rootDir and blocks on FIFOs/special files).
	f, dbInfo, err := openRegularUnderRoot(rootDir, dbPath)
	if err != nil {
		return nil
	}
	dbStat := adapters.SnapshotOpenFileStat(f, dbInfo)
	_ = f.Close()
	var walStat, journalStat adapters.FileStatSnapshot

	// Also verify sibling SQLite WAL/SHM files (if present) are non-symlink regular files inside rootDir.
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		sib := dbPath + suffix
		if info, lerr := os.Lstat(sib); lerr == nil {
			if fssec.IsReparseOrSymlink(info) || !info.Mode().IsRegular() {
				return nil
			}
			sf, sInfo, serr := openRegularUnderRoot(rootDir, sib)
			if serr != nil {
				return nil
			}
			switch suffix {
			case "-wal":
				walStat = adapters.SnapshotOpenFileStat(sf, sInfo)
			case "-journal":
				journalStat = adapters.SnapshotOpenFileStat(sf, sInfo)
			}
			_ = sf.Close()
		}
	}

	a.summaryMu.Lock()
	if cached, ok := a.summaryCache[cleanDBPath]; ok &&
		cached.dbStat == dbStat &&
		cached.walStat == walStat &&
		cached.journalStat == journalStat {
		a.summaryMu.Unlock()
		return cached.metas
	}
	a.summaryMu.Unlock()

	// Try standard read-only mode first; fall back to immutable read-only when WAL exists without -shm.
	queries := []string{
		"mode=ro&_busy_timeout=2000",
		"mode=ro&immutable=1&_busy_timeout=2000",
	}
	var lastErr error
	for _, rawQuery := range queries {
		uri := buildSQLiteFileURI(dbPath, rawQuery)
		metas, err := querySummaryMetadata(ctx, uri)
		if err == nil {
			a.summaryQueryCount.Add(1)
			a.summaryMu.Lock()
			if a.summaryCache == nil {
				a.summaryCache = make(map[string]cachedSummaryDB)
			}
			a.summaryCache[cleanDBPath] = cachedSummaryDB{
				dbStat:      dbStat,
				walStat:     walStat,
				journalStat: journalStat,
				metas:       metas,
			}
			a.summaryMu.Unlock()
			return metas
		}
		lastErr = err
	}
	if lastErr != nil {
		log.Printf("agy: failed reading conversation_summaries.db (%s): %v", dbPath, lastErr)
	}
	return nil
}

func querySummaryMetadata(ctx context.Context, uri string) (map[string]summaryMeta, error) {
	db, err := sql.Open("sqlite", uri)
	if err != nil {
		return nil, err
	}
	defer db.Close()

	rows, err := db.QueryContext(ctx, `
		SELECT conversation_id, title, workspace_uris, status, parent_conversation_id, nesting_depth, last_modified_time
		FROM conversation_summaries`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make(map[string]summaryMeta)
	for rows.Next() {
		var convID, title, urisRaw, status, parentID, modRaw string
		var depth int
		if err := rows.Scan(&convID, &title, &urisRaw, &status, &parentID, &depth, &modRaw); err != nil {
			continue
		}
		convID = strings.TrimSpace(convID)
		if convID == "" {
			continue
		}
		wsPaths := workspacePaths(urisRaw)
		firstPath := ""
		if len(wsPaths) > 0 {
			firstPath = wsPaths[0]
		}
		out[convID] = summaryMeta{
			Title:          strings.TrimSpace(title),
			ProjectPath:    firstPath,
			WorkspacePaths: wsPaths,
			Status:         strings.TrimSpace(status),
			ParentID:       strings.TrimSpace(parentID),
			NestingDepth:   depth,
			UpdatedAt:      parseSQLiteTimestamp(modRaw),
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func buildSQLiteFileURI(dbPath, rawQuery string) string {
	slash := strings.ReplaceAll(filepath.ToSlash(dbPath), "\\", "/")
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	return (&url.URL{
		Scheme:   "file",
		Path:     slash,
		RawQuery: rawQuery,
	}).String()
}

func parseFileURIPath(raw string) (string, bool) {
	return parseFileURIPathForOS(raw, runtime.GOOS)
}

func parseFileURIPathForOS(raw, goos string) (string, bool) {
	u, err := url.Parse(raw)
	if err != nil || !strings.EqualFold(u.Scheme, "file") || u.Path == "" {
		return "", false
	}
	if u.Host != "" && !strings.EqualFold(u.Host, "localhost") {
		return "", false
	}
	p := u.Path
	// Windows file URIs look like file:///C:/Users/alice/proj where u.Path is "/C:/Users/alice/proj".
	if len(p) >= 3 && p[0] == '/' && ((p[1] >= 'A' && p[1] <= 'Z') || (p[1] >= 'a' && p[1] <= 'z')) && p[2] == ':' {
		p = p[1:]
		if goos == "windows" {
			winPath := strings.TrimRight(strings.ReplaceAll(p, "/", `\`), `\`)
			if len(winPath) == 2 && winPath[1] == ':' {
				winPath += `\`
			}
			return winPath, true
		}
		return p, true
	}
	return path.Clean(p), true
}

func workspacePaths(urisRaw string) []string {
	var uris []string
	if json.Unmarshal([]byte(urisRaw), &uris) != nil {
		return nil
	}
	var out []string
	for _, raw := range uris {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		if strings.HasPrefix(raw, "file://") {
			if parsed, ok := parseFileURIPath(raw); ok && parsed != "" {
				out = append(out, parsed)
			}
			continue
		}
		if filepath.IsAbs(raw) {
			out = append(out, filepath.Clean(raw))
		}
	}
	return out
}

func selectWorkspacePathWithMatcher(paths []string, matcher *adapters.AllowedPathMatcher) string {
	if len(paths) == 0 {
		return ""
	}
	if len(paths) == 1 {
		return paths[0]
	}
	// Keep only the most specific (leaf) workspace paths so an ancestor such as $HOME
	// does not shadow a nested project or sensitive/internal directory (e.g. ~/.hydra/...).
	leaves := make([]string, 0, len(paths))
	for i, p := range paths {
		shadowed := false
		for j, other := range paths {
			if i != j && isSubpath(p, other) {
				shadowed = true
				break
			}
		}
		if !shadowed {
			leaves = append(leaves, p)
		}
	}
	for _, p := range leaves {
		if matcher != nil && matcher.Allowed(p) {
			return p
		}
	}
	if len(leaves) > 0 {
		return leaves[0]
	}
	return ""
}

func selectWorkspacePath(ctx context.Context, paths []string, allowedRoots []string) string {
	return selectWorkspacePathWithMatcher(paths, adapters.NewAllowedPathMatcher(ctx, allowedRoots))
}

func isSubpath(parent, candidate string) bool {
	rel, err := filepath.Rel(filepath.Clean(parent), filepath.Clean(candidate))
	if err != nil || rel == "." || rel == ".." {
		return false
	}
	return !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func parseSQLiteTimestamp(raw string) int64 {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return 0
	}
	layouts := []string{
		time.RFC3339Nano,
		"2006-01-02 15:04:05.999999999-07:00",
		"2006-01-02 15:04:05-07:00",
		"2006-01-02 15:04:05.999999999Z07:00",
		"2006-01-02 15:04:05",
	}
	for _, layout := range layouts {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.Unix()
		}
	}
	return 0
}
