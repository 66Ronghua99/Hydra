package opencode

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	_ "modernc.org/sqlite"
)

var (
	_ adapters.AgentAdapter            = (*Adapter)(nil)
	_ adapters.ExtraWatchFilesProvider = (*Adapter)(nil)
	_ adapters.MetadataParser          = (*Adapter)(nil)
	_ adapters.CacheInvalidator        = (*Adapter)(nil)
)

type cachedDBSnapshot struct {
	dbStat      adapters.FileStatSnapshot
	walStat     adapters.FileStatSnapshot
	journalStat adapters.FileStatSnapshot
	sessions    map[string]*adapters.SessionRecord
	order       []string
}

// Adapter discovers and parses OpenCode sessions strictly read-only from OpenCode's
// local SQLite database (opencode.db), stripping reasoning/tool/step/patch/system
// parts locally to enforce Hydra's Content-Only sync invariant.
type Adapter struct {
	dbPath         string
	binary         string
	mu             sync.Mutex
	cache          *cachedDBSnapshot
	warnedSchema   bool
	queryCount     atomic.Int64
	immutableCount atomic.Int64
}

// New constructs an OpenCode AgentAdapter.
// DB path precedence: explicit dbPath > $OPENCODE_DATA/opencode.db > OS default.
func New(dbPath, binary string) *Adapter {
	resolvedDB := resolveDBPath(dbPath, runtime.GOOS, os.Getenv, os.UserHomeDir)
	bin := strings.TrimSpace(binary)
	if bin == "" {
		bin = "opencode"
	}
	return &Adapter{
		dbPath: resolvedDB,
		binary: bin,
	}
}

func resolveDBPath(override, goos string, getenv func(string) string, userHome func() (string, error)) string {
	if trimmed := strings.TrimSpace(override); trimmed != "" {
		return filepath.Clean(trimmed)
	}
	if getenv != nil {
		if dataDir := strings.TrimSpace(getenv("OPENCODE_DATA")); dataDir != "" {
			return filepath.Clean(filepath.Join(dataDir, "opencode.db"))
		}
	}
	home := ""
	if userHome != nil {
		home, _ = userHome()
	}
	home = strings.TrimSpace(home)
	if goos == "windows" {
		localApp := ""
		if getenv != nil {
			localApp = strings.TrimSpace(getenv("LOCALAPPDATA"))
		}
		if localApp != "" {
			winPath := filepath.Clean(filepath.Join(localApp, "opencode", "opencode.db"))
			if _, err := os.Stat(winPath); err == nil {
				return winPath
			}
			if home != "" {
				unixFallback := filepath.Clean(filepath.Join(home, ".local", "share", "opencode", "opencode.db"))
				if _, err := os.Stat(unixFallback); err == nil {
					return unixFallback
				}
			}
			return winPath
		}
		if home != "" {
			return filepath.Clean(filepath.Join(home, ".local", "share", "opencode", "opencode.db"))
		}
		return ""
	}
	if getenv != nil {
		if xdg := strings.TrimSpace(getenv("XDG_DATA_HOME")); xdg != "" {
			return filepath.Clean(filepath.Join(xdg, "opencode", "opencode.db"))
		}
	}
	if home == "" {
		return ""
	}
	return filepath.Clean(filepath.Join(home, ".local", "share", "opencode", "opencode.db"))
}

func (a *Adapter) Name() string       { return "opencode" }
func (a *Adapter) BinaryName() string { return filepath.Base(a.binary) }

func (a *Adapter) WatchRoots() []string {
	if strings.TrimSpace(a.dbPath) == "" {
		return nil
	}
	return []string{filepath.Dir(a.dbPath)}
}

// ExtraWatchFiles returns opencode.db and opencode.db-wal only when the parent
// directory already exists as a real directory so fsnotify never fails on hosts
// without OpenCode installed.
func (a *Adapter) ExtraWatchFiles() []string {
	if strings.TrimSpace(a.dbPath) == "" {
		return nil
	}
	dir := filepath.Dir(a.dbPath)
	info, err := os.Lstat(dir)
	if err != nil || fssec.IsReparseOrSymlink(info) || !info.IsDir() {
		return nil
	}
	return []string{a.dbPath, a.dbPath + "-wal"}
}

// InvalidateCaches clears all cached SQLite session snapshots.
func (a *Adapter) InvalidateCaches() {
	if a == nil {
		return
	}
	a.mu.Lock()
	a.cache = nil
	a.warnedSchema = false
	a.mu.Unlock()
}

func sessionFilePath(dbPath, sessionID string) string {
	return filepath.Clean(dbPath) + "#" + sessionID
}

func splitSessionFilePath(raw string) (dbPath, sessionID string, ok bool) {
	idx := strings.LastIndexByte(raw, '#')
	if idx <= 0 || idx == len(raw)-1 {
		return "", "", false
	}
	dbPath = filepath.Clean(strings.TrimSpace(raw[:idx]))
	sessionID = strings.TrimSpace(raw[idx+1:])
	if dbPath == "" || validateSessionID(sessionID) != nil {
		return "", "", false
	}
	return dbPath, sessionID, true
}

func validateSessionID(id string) error {
	if id == "" || strings.TrimSpace(id) != id {
		return fmt.Errorf("opencode: invalid session id")
	}
	if strings.HasPrefix(id, "-") || id == "." || id == ".." {
		return fmt.Errorf("opencode: invalid session id %q", id)
	}
	for _, r := range id {
		if r == 0 || r == '/' || r == '\\' || r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return fmt.Errorf("opencode: invalid session id %q", id)
		}
	}
	return nil
}

// Discover scans opencode.db read-only and returns metadata records for all
// sessions whose directory is allowed under allowedRoots.
func (a *Adapter) Discover(ctx context.Context, allowedRoots []string) ([]adapters.SessionRecord, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if strings.TrimSpace(a.dbPath) == "" {
		a.InvalidateCaches()
		return nil, nil
	}
	snap, err := a.loadSnapshot(ctx, a.dbPath)
	if err != nil {
		return nil, err
	}
	if snap == nil || len(snap.order) == 0 {
		return nil, nil
	}
	matcher := adapters.NewAllowedPathMatcher(ctx, allowedRoots)
	out := make([]adapters.SessionRecord, 0, len(snap.order))
	for _, id := range snap.order {
		rec := snap.sessions[id]
		if rec == nil || !matcher.Allowed(rec.ProjectPath) {
			continue
		}
		out = append(out, *adapters.CloneSessionMetadata(rec))
	}
	return out, nil
}

// ParseSessionFile parses full content-only messages for `<dbPath>#<sessionID>`.
func (a *Adapter) ParseSessionFile(filePath string) (*adapters.SessionRecord, error) {
	return a.parseByRef(filePath, true)
}

// ParseSessionMetadata returns metadata without cloning full Messages slice.
func (a *Adapter) ParseSessionMetadata(filePath string) (*adapters.SessionRecord, error) {
	return a.parseByRef(filePath, false)
}

func (a *Adapter) parseByRef(filePath string, includeMessages bool) (*adapters.SessionRecord, error) {
	dbPath, sessionID, ok := splitSessionFilePath(filePath)
	if !ok {
		return nil, fmt.Errorf("opencode: invalid session file reference %q", filePath)
	}
	if !sameCleanPath(dbPath, a.dbPath) {
		return nil, os.ErrPermission
	}
	snap, err := a.loadSnapshot(context.Background(), dbPath)
	if err != nil {
		return nil, err
	}
	if snap == nil {
		return nil, os.ErrNotExist
	}
	rec := snap.sessions[sessionID]
	if rec == nil {
		return nil, os.ErrNotExist
	}
	if includeMessages {
		return adapters.CloneSessionRecord(rec), nil
	}
	return adapters.CloneSessionMetadata(rec), nil
}

func sameCleanPath(a, b string) bool {
	ca := filepath.Clean(a)
	cb := filepath.Clean(b)
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.EqualFold(ca, cb)
	}
	return ca == cb
}

func inspectRegularDBFiles(dbPath string) (dbStat, walStat, journalStat adapters.FileStatSnapshot, exists bool, err error) {
	cleanDB := filepath.Clean(dbPath)
	dir := filepath.Dir(cleanDB)
	dirInfo, derr := os.Lstat(dir)
	if derr != nil {
		if errors.Is(derr, os.ErrNotExist) {
			return dbStat, walStat, journalStat, false, nil
		}
		return dbStat, walStat, journalStat, false, derr
	}
	if fssec.IsReparseOrSymlink(dirInfo) || !dirInfo.IsDir() {
		return dbStat, walStat, journalStat, false, os.ErrPermission
	}

	dbInfo, lerr := os.Lstat(cleanDB)
	if lerr != nil {
		if errors.Is(lerr, os.ErrNotExist) {
			return dbStat, walStat, journalStat, false, nil
		}
		return dbStat, walStat, journalStat, false, lerr
	}
	if fssec.IsReparseOrSymlink(dbInfo) || !dbInfo.Mode().IsRegular() {
		return dbStat, walStat, journalStat, false, os.ErrPermission
	}
	dbStat = adapters.SnapshotFileStatAt(cleanDB, dbInfo)

	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		sib := cleanDB + suffix
		sInfo, serr := os.Lstat(sib)
		if serr != nil {
			if errors.Is(serr, os.ErrNotExist) {
				continue
			}
			return dbStat, walStat, journalStat, false, serr
		}
		if fssec.IsReparseOrSymlink(sInfo) || !sInfo.Mode().IsRegular() {
			return dbStat, walStat, journalStat, false, os.ErrPermission
		}
		switch suffix {
		case "-wal":
			walStat = adapters.SnapshotFileStatAt(sib, sInfo)
		case "-journal":
			journalStat = adapters.SnapshotFileStatAt(sib, sInfo)
		}
	}
	return dbStat, walStat, journalStat, true, nil
}

func (a *Adapter) loadSnapshot(ctx context.Context, dbPath string) (*cachedDBSnapshot, error) {
	dbStat, walStat, journalStat, exists, err := inspectRegularDBFiles(dbPath)
	if err != nil {
		a.mu.Lock()
		a.cache = nil
		a.mu.Unlock()
		if errors.Is(err, os.ErrPermission) {
			return nil, nil
		}
		return nil, err
	}
	if !exists {
		a.mu.Lock()
		a.cache = nil
		a.mu.Unlock()
		return nil, nil
	}

	a.mu.Lock()
	if a.cache != nil &&
		a.cache.dbStat == dbStat &&
		a.cache.walStat == walStat &&
		a.cache.journalStat == journalStat {
		cached := a.cache
		a.mu.Unlock()
		return cached, nil
	}
	a.mu.Unlock()

	sessions, order, schemaMissing, qErr := a.queryAllSessionsReadOnly(ctx, dbPath, walStat.Exists && walStat.Size > 0)
	if qErr != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		log.Printf("opencode: degraded read of %s: %v", dbPath, qErr)
		return nil, nil
	}
	if schemaMissing {
		a.mu.Lock()
		if !a.warnedSchema {
			a.warnedSchema = true
			log.Printf("opencode: %s missing expected session/message/part tables; degrading to empty list", dbPath)
		}
		a.cache = &cachedDBSnapshot{
			dbStat:      dbStat,
			walStat:     walStat,
			journalStat: journalStat,
			sessions:    map[string]*adapters.SessionRecord{},
		}
		snap := a.cache
		a.mu.Unlock()
		return snap, nil
	}

	snap := &cachedDBSnapshot{
		dbStat:      dbStat,
		walStat:     walStat,
		journalStat: journalStat,
		sessions:    sessions,
		order:       order,
	}
	a.mu.Lock()
	a.cache = snap
	a.warnedSchema = false
	a.mu.Unlock()
	return snap, nil
}

func buildSQLiteFileURI(dbPath, rawQuery string) string {
	slash := strings.ReplaceAll(filepath.ToSlash(filepath.Clean(dbPath)), "\\", "/")
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	return (&url.URL{
		Scheme:   "file",
		Path:     slash,
		RawQuery: rawQuery,
	}).String()
}

func (a *Adapter) queryAllSessionsReadOnly(ctx context.Context, dbPath string, hasActiveWAL bool) (map[string]*adapters.SessionRecord, []string, bool, error) {
	// Strictly read-only:
	// - When an active non-empty -wal file exists, open with mode=ro first so SQLite
	//   reads uncheckpointed WAL frames, falling back to immutable=1 if the directory
	//   is read-only and cannot host a -shm file.
	// - When no non-empty -wal file exists, open with immutable=1 directly so SQLite
	//   never creates sidecar -wal/-shm files or alters directory state.
	var queries []struct {
		raw       string
		immutable bool
	}
	if hasActiveWAL {
		queries = []struct {
			raw       string
			immutable bool
		}{
			{raw: "mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(2000)", immutable: false},
			{raw: "mode=ro&immutable=1&_pragma=query_only(1)&_pragma=busy_timeout(2000)", immutable: true},
		}
	} else {
		queries = []struct {
			raw       string
			immutable bool
		}{
			{raw: "mode=ro&immutable=1&_pragma=query_only(1)&_pragma=busy_timeout(2000)", immutable: true},
			{raw: "mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(2000)", immutable: false},
		}
	}

	var lastErr error
	for _, q := range queries {
		if ctx.Err() != nil {
			return nil, nil, false, ctx.Err()
		}
		uri := buildSQLiteFileURI(dbPath, q.raw)
		sessions, order, schemaMissing, err := queryOpenCodeDB(ctx, dbPath, uri)
		if err == nil {
			a.queryCount.Add(1)
			if q.immutable {
				a.immutableCount.Add(1)
			}
			return sessions, order, schemaMissing, nil
		}
		lastErr = err
	}
	return nil, nil, false, lastErr
}

type rawSessionRow struct {
	id          string
	title       string
	directory   string
	parentID    string
	timeCreated int64
	timeUpdated int64
}

type rawMessageRow struct {
	id          string
	sessionID   string
	timeCreated int64
	data        string
}

type rawPartRow struct {
	id          string
	messageID   string
	timeCreated int64
	data        string
}

func queryOpenCodeDB(ctx context.Context, dbPath, uri string) (map[string]*adapters.SessionRecord, []string, bool, error) {
	db, err := sql.Open("sqlite", uri)
	if err != nil {
		return nil, nil, false, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	hasSchema, err := hasRequiredTables(ctx, db)
	if err != nil {
		return nil, nil, false, err
	}
	if !hasSchema {
		return nil, nil, true, nil
	}

	sessionCols, err := tableColumnSet(ctx, db, "session")
	if err != nil {
		return nil, nil, false, err
	}
	if !sessionCols["id"] || !sessionCols["directory"] {
		return nil, nil, true, nil
	}

	titleExpr := "''"
	if sessionCols["title"] {
		titleExpr = "COALESCE(title, '')"
	}
	parentExpr := "''"
	if sessionCols["parent_id"] {
		parentExpr = "COALESCE(parent_id, '')"
	}
	createdExpr := "0"
	if sessionCols["time_created"] {
		createdExpr = "COALESCE(time_created, 0)"
	}
	updatedExpr := createdExpr
	if sessionCols["time_updated"] {
		updatedExpr = "COALESCE(time_updated, 0)"
	}

	sessQuery := fmt.Sprintf(
		`SELECT COALESCE(id, ''), %s, COALESCE(directory, ''), %s, %s, %s FROM session ORDER BY %s DESC, id ASC`,
		titleExpr, parentExpr, createdExpr, updatedExpr, updatedExpr,
	)
	sRows, err := db.QueryContext(ctx, sessQuery)
	if err != nil {
		return nil, nil, false, err
	}
	var sessionList []rawSessionRow
	for sRows.Next() {
		var r rawSessionRow
		if err := sRows.Scan(&r.id, &r.title, &r.directory, &r.parentID, &r.timeCreated, &r.timeUpdated); err != nil {
			continue
		}
		r.id = strings.TrimSpace(r.id)
		r.directory = strings.TrimSpace(r.directory)
		if r.id == "" || validateSessionID(r.id) != nil {
			continue
		}
		sessionList = append(sessionList, r)
	}
	sErr := sRows.Err()
	_ = sRows.Close()
	if sErr != nil {
		return nil, nil, false, sErr
	}

	msgCols, err := tableColumnSet(ctx, db, "message")
	if err != nil {
		return nil, nil, false, err
	}
	partCols, err := tableColumnSet(ctx, db, "part")
	if err != nil {
		return nil, nil, false, err
	}
	if !msgCols["id"] || !msgCols["session_id"] || !msgCols["data"] || !partCols["id"] || !partCols["message_id"] || !partCols["data"] {
		return nil, nil, true, nil
	}

	msgCreated := "0"
	if msgCols["time_created"] {
		msgCreated = "COALESCE(time_created, 0)"
	}
	partCreated := "0"
	if partCols["time_created"] {
		partCreated = "COALESCE(time_created, 0)"
	}

	mRows, err := db.QueryContext(ctx, fmt.Sprintf(
		`SELECT COALESCE(id, ''), COALESCE(session_id, ''), %s, COALESCE(data, '') FROM message ORDER BY %s ASC, id ASC`,
		msgCreated, msgCreated,
	))
	if err != nil {
		return nil, nil, false, err
	}
	msgsBySession := make(map[string][]rawMessageRow)
	for mRows.Next() {
		var r rawMessageRow
		if err := mRows.Scan(&r.id, &r.sessionID, &r.timeCreated, &r.data); err != nil {
			continue
		}
		r.id = strings.TrimSpace(r.id)
		r.sessionID = strings.TrimSpace(r.sessionID)
		if r.id == "" || r.sessionID == "" {
			continue
		}
		msgsBySession[r.sessionID] = append(msgsBySession[r.sessionID], r)
	}
	mErr := mRows.Err()
	_ = mRows.Close()
	if mErr != nil {
		return nil, nil, false, mErr
	}

	pRows, err := db.QueryContext(ctx, fmt.Sprintf(
		`SELECT COALESCE(id, ''), COALESCE(message_id, ''), %s, COALESCE(data, '') FROM part ORDER BY %s ASC, id ASC`,
		partCreated, partCreated,
	))
	if err != nil {
		return nil, nil, false, err
	}
	partsByMessage := make(map[string][]rawPartRow)
	for pRows.Next() {
		var r rawPartRow
		if err := pRows.Scan(&r.id, &r.messageID, &r.timeCreated, &r.data); err != nil {
			continue
		}
		r.messageID = strings.TrimSpace(r.messageID)
		if r.messageID == "" {
			continue
		}
		partsByMessage[r.messageID] = append(partsByMessage[r.messageID], r)
	}
	pErr := pRows.Err()
	_ = pRows.Close()
	if pErr != nil {
		return nil, nil, false, pErr
	}

	sessions := make(map[string]*adapters.SessionRecord, len(sessionList))
	order := make([]string, 0, len(sessionList))
	for _, s := range sessionList {
		rec := buildSessionRecord(dbPath, s, msgsBySession[s.id], partsByMessage)
		sessions[s.id] = rec
		order = append(order, s.id)
	}
	return sessions, order, false, nil
}

func hasRequiredTables(ctx context.Context, db *sql.DB) (bool, error) {
	rows, err := db.QueryContext(ctx, `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session', 'message', 'part')`)
	if err != nil {
		return false, err
	}
	defer rows.Close()
	found := make(map[string]bool, 3)
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err == nil {
			found[strings.ToLower(strings.TrimSpace(name))] = true
		}
	}
	if err := rows.Err(); err != nil {
		return false, err
	}
	return found["session"] && found["message"] && found["part"], nil
}

func tableColumnSet(ctx context.Context, db *sql.DB, table string) (map[string]bool, error) {
	switch table {
	case "session", "message", "part":
	default:
		return nil, fmt.Errorf("unexpected table %q", table)
	}
	rows, err := db.QueryContext(ctx, fmt.Sprintf("PRAGMA table_info(%s)", table))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	cols := make(map[string]bool)
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull int
		var dflt sql.NullString
		var pk int
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err == nil {
			cols[strings.ToLower(strings.TrimSpace(name))] = true
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return cols, nil
}

type openCodeMessageData struct {
	Role string `json:"role"`
}

type openCodePartData struct {
	Type      string `json:"type"`
	Text      string `json:"text"`
	Synthetic bool   `json:"synthetic"`
	Ignored   bool   `json:"ignored"`
}

func extractVisiblePartText(rawData string) (string, bool) {
	if !utf8.ValidString(rawData) {
		return "", false
	}
	trimmedRaw := strings.TrimSpace(rawData)
	if trimmedRaw == "" {
		return "", false
	}
	var p openCodePartData
	if err := json.Unmarshal([]byte(trimmedRaw), &p); err != nil {
		return "", false
	}
	if p.Synthetic || p.Ignored {
		return "", false
	}
	if strings.ToLower(strings.TrimSpace(p.Type)) != "text" {
		return "", false
	}
	if !utf8.ValidString(p.Text) {
		return "", false
	}
	text := strings.TrimSpace(p.Text)
	if text == "" {
		return "", false
	}
	return text, true
}

func normalizeUnixSeconds(raw int64) int64 {
	if raw <= 0 {
		return 0
	}
	// OpenCode timestamps are typically Unix milliseconds.
	if raw > 1_000_000_000_000 {
		return raw / 1000
	}
	return raw
}

func buildSessionRecord(
	dbPath string,
	s rawSessionRow,
	msgs []rawMessageRow,
	partsByMessage map[string][]rawPartRow,
) *adapters.SessionRecord {
	var (
		contentMsgs             []protocol.ContentMessage
		seq                     int64
		userCount               int
		latestUserSeq           int64
		latestAssistantSeq      int64
		latestAssistantMarkdown string
		firstUserMarkdown       string
		latestMsgTS             int64
	)

	for _, m := range msgs {
		if !utf8.ValidString(m.data) {
			continue
		}
		var md openCodeMessageData
		if err := json.Unmarshal([]byte(strings.TrimSpace(m.data)), &md); err != nil {
			continue
		}
		role := strings.ToLower(strings.TrimSpace(md.Role))
		if role != "user" && role != "assistant" {
			continue
		}

		parts := partsByMessage[m.id]
		var chunks []string
		for _, pr := range parts {
			if txt, ok := extractVisiblePartText(pr.data); ok {
				chunks = append(chunks, txt)
			}
		}
		if len(chunks) == 0 {
			continue
		}
		markdown := strings.Join(chunks, "\n\n")
		ts := normalizeUnixSeconds(m.timeCreated)
		if ts > latestMsgTS {
			latestMsgTS = ts
		}
		seq++
		contentMsgs = append(contentMsgs, protocol.ContentMessage{
			Seq:       seq,
			Role:      role,
			Markdown:  markdown,
			Timestamp: ts,
			Origin:    "local",
		})
		if role == "user" {
			userCount++
			latestUserSeq = seq
			if firstUserMarkdown == "" {
				firstUserMarkdown = markdown
			}
		} else {
			latestAssistantSeq = seq
			latestAssistantMarkdown = markdown
		}
	}

	updatedAt := normalizeUnixSeconds(s.timeUpdated)
	if updatedAt == 0 {
		updatedAt = normalizeUnixSeconds(s.timeCreated)
	}
	if latestMsgTS > updatedAt {
		updatedAt = latestMsgTS
	}
	if updatedAt == 0 {
		updatedAt = time.Now().Unix()
	}

	title := strings.TrimSpace(s.title)
	if title == "" {
		if firstUserMarkdown != "" {
			title = adapters.TruncatePreview(firstUserMarkdown, 60)
		} else {
			title = s.id
		}
	}

	projectPath := ""
	if trimmedDir := strings.TrimSpace(s.directory); trimmedDir != "" && filepath.IsAbs(trimmedDir) {
		projectPath = filepath.Clean(trimmedDir)
	}

	return &adapters.SessionRecord{
		AgentType:               "opencode",
		SessionID:               s.id,
		Title:                   title,
		ProjectPath:             projectPath,
		FilePath:                sessionFilePath(dbPath, s.id),
		Status:                  "idle",
		IsAutomated:             strings.TrimSpace(s.parentID) != "",
		UpdatedAt:               updatedAt,
		Messages:                contentMsgs,
		UserMessageCount:        userCount,
		LatestUserSeq:           latestUserSeq,
		LatestAssistantSeq:      latestAssistantSeq,
		LatestAssistantMarkdown: latestAssistantMarkdown,
	}
}

func (a *Adapter) RunNewSession(ctx context.Context, projectPath, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	trimmedPath := strings.TrimSpace(projectPath)
	if trimmedPath == "" || !filepath.IsAbs(trimmedPath) || strings.ContainsRune(trimmedPath, 0) {
		return nil, fmt.Errorf("opencode: absolute project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("opencode: prompt must not contain NUL byte")
	}
	bin := a.binary
	if strings.TrimSpace(opts.Policy.BinaryPath) != "" {
		bin = strings.TrimSpace(opts.Policy.BinaryPath)
	}
	cmd, err := procutil.PrepareCommandContext(ctx, bin, []string{"run", "--", prompt}, procutil.LaunchOptions{
		AgentType:        a.Name(),
		AllowCmdFallback: false,
	})
	if err != nil {
		return nil, err
	}
	cmd.Dir = filepath.Clean(trimmedPath)
	return cmd, nil
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := validateSessionID(rec.SessionID); err != nil {
		return nil, err
	}
	trimmedPath := strings.TrimSpace(rec.ProjectPath)
	if trimmedPath == "" || !filepath.IsAbs(trimmedPath) || strings.ContainsRune(trimmedPath, 0) {
		return nil, fmt.Errorf("opencode: absolute project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("opencode: prompt must not contain NUL byte")
	}
	bin := a.binary
	if strings.TrimSpace(opts.Policy.BinaryPath) != "" {
		bin = strings.TrimSpace(opts.Policy.BinaryPath)
	}
	cmd, err := procutil.PrepareCommandContext(ctx, bin, []string{"run", "--session=" + rec.SessionID, "--", prompt}, procutil.LaunchOptions{
		AgentType:        a.Name(),
		AllowCmdFallback: false,
	})
	if err != nil {
		return nil, err
	}
	cmd.Dir = filepath.Clean(trimmedPath)
	return cmd, nil
}
