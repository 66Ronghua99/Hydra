package agy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/fssec"
)

func (a *Adapter) Discover(ctx context.Context, allowedRoots []string) ([]adapters.SessionRecord, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	now := time.Now()
	if a.nowFunc != nil {
		now = a.nowFunc()
	}

	seenPaths := make(map[string]struct{})
	scanComplete := true
	pathMatcher := adapters.NewAllowedPathMatcher(ctx, allowedRoots)

	primaryRoot := filepath.Dir(a.brainRoot)
	primaryDB := filepath.Join(primaryRoot, "conversation_summaries.db")
	out, primaryComplete, err := a.discoverBrainRoot(ctx, primaryRoot, a.brainRoot, primaryDB, allowedRoots, pathMatcher, now, "", "", seenPaths)
	if err != nil {
		return nil, err
	}
	if !primaryComplete {
		scanComplete = false
	}
	if a.orcaSessionsRoot == "" {
		if ctx.Err() == nil && scanComplete {
			a.cache.Prune(seenPaths)
		}
		return out, nil
	}

	seenPrimary := make(map[string]struct{}, len(out))
	for _, rec := range out {
		seenPrimary[rec.SessionID] = struct{}{}
	}

	orcaEntries, err := os.ReadDir(a.orcaSessionsRoot)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			scanComplete = false
		}
		if ctx.Err() == nil && scanComplete {
			a.cache.Prune(seenPaths)
		}
		return out, nil
	}
	orcaBest := make(map[string]adapters.SessionRecord)
	for _, sub := range orcaEntries {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !sub.IsDir() || sub.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || strings.HasPrefix(sub.Name(), ".") {
			continue
		}
		subDir := filepath.Join(a.orcaSessionsRoot, sub.Name())
		brainDir := filepath.Join(subDir, "brain")
		dbPath := filepath.Join(subDir, "conversation_summaries.db")
		recs, subComplete, derr := a.discoverBrainRoot(ctx, subDir, brainDir, dbPath, allowedRoots, pathMatcher, now, subDir, "orca", seenPaths)
		if derr != nil {
			return nil, derr
		}
		if !subComplete {
			scanComplete = false
		}
		for _, rec := range recs {
			if _, dup := seenPrimary[rec.SessionID]; dup {
				continue
			}
			if prev, exists := orcaBest[rec.SessionID]; !exists ||
				rec.UpdatedAt > prev.UpdatedAt ||
				(rec.UpdatedAt == prev.UpdatedAt && rec.FilePath < prev.FilePath) {
				orcaBest[rec.SessionID] = rec
			}
		}
	}
	if len(orcaBest) > 0 {
		orcaIDs := make([]string, 0, len(orcaBest))
		for id := range orcaBest {
			orcaIDs = append(orcaIDs, id)
		}
		sort.Strings(orcaIDs)
		for _, id := range orcaIDs {
			out = append(out, orcaBest[id])
		}
	}
	if ctx.Err() == nil && scanComplete {
		a.cache.Prune(seenPaths)
	}
	return out, nil
}

func (a *Adapter) discoverBrainRoot(
	ctx context.Context,
	summaryRootDir, brainDir, dbPath string,
	allowedRoots []string,
	pathMatcher *adapters.AllowedPathMatcher,
	now time.Time,
	appDataDir string,
	externalSource string,
	seenPaths map[string]struct{},
) ([]adapters.SessionRecord, bool, error) {
	brainInfo, lerr := os.Lstat(brainDir)
	if lerr != nil {
		if errors.Is(lerr, os.ErrNotExist) {
			return nil, true, nil
		}
		return nil, false, nil
	}
	if !brainInfo.IsDir() || fssec.IsReparseOrSymlink(brainInfo) {
		return nil, true, nil
	}
	var (
		brainReal string
		brainRoot *os.Root
	)
	ensureBrainRoot := func() (*os.Root, error) {
		if brainRoot != nil {
			return brainRoot, nil
		}
		var err error
		brainReal, err = filepath.EvalSymlinks(filepath.Clean(brainDir))
		if err != nil {
			return nil, err
		}
		brainRoot, err = os.OpenRoot(brainReal)
		return brainRoot, err
	}
	defer func() {
		if brainRoot != nil {
			_ = brainRoot.Close()
		}
	}()

	entries, err := os.ReadDir(brainDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, true, nil
		}
		return nil, false, nil
	}
	metas := a.loadSummaryMetadata(ctx, summaryRootDir, dbPath)
	fromOrca := appDataDir != ""
	out := make([]adapters.SessionRecord, 0, len(entries))
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		if !e.IsDir() || e.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		convName := e.Name()
		sysGenDir := filepath.Join(brainDir, convName, ".system_generated")
		sysGenInfo, sysGenErr := os.Lstat(sysGenDir)
		if sysGenErr != nil || !sysGenInfo.IsDir() || fssec.IsReparseOrSymlink(sysGenInfo) {
			continue
		}
		logsDir := filepath.Join(sysGenDir, "logs")
		logsInfo, logsErr := os.Lstat(logsDir)
		if logsErr != nil || !logsInfo.IsDir() || fssec.IsReparseOrSymlink(logsInfo) {
			continue
		}
		logsDirInode := adapters.FilePathInode(logsDir, logsInfo)

		tp := filepath.Join(logsDir, "transcript.jsonl")
		fullTP := filepath.Join(logsDir, "transcript_full.jsonl")
		isFullTranscript := false
		info, lstatErr := os.Lstat(tp)
		if lstatErr != nil {
			if errors.Is(lstatErr, os.ErrNotExist) {
				info, lstatErr = os.Lstat(fullTP)
				if lstatErr != nil {
					continue
				}
				tp = fullTP
				isFullTranscript = true
			} else {
				continue
			}
		}
		if fssec.IsReparseOrSymlink(info) || !info.Mode().IsRegular() {
			a.cache.Delete(filepath.Clean(tp))
			continue
		}

		cleanTP := filepath.Clean(tp)
		var rec *adapters.SessionRecord
		var fullStat adapters.FileStatSnapshot
		fullStatChecked := false
		if key, hasKey := adapters.NewFileStatKey(cleanTP, info); hasKey {
			if entry, hit := a.cache.Get(cleanTP); hit &&
				entry.key == key &&
				entry.fromOrca == fromOrca &&
				logsDirInode != 0 &&
				entry.logsDirInode == logsDirInode {
				// Only stat transcript_full.jsonl on cache hit when it previously existed
				// or this session has unresolved truncated entries waiting for hydration.
				if !isFullTranscript && (entry.fullStat.Exists || entry.unresolvedHydrationCount > 0) {
					if fiFull, ferr := os.Lstat(fullTP); ferr == nil &&
						!fssec.IsReparseOrSymlink(fiFull) && fiFull.Mode().IsRegular() {
						fullStat = adapters.SnapshotFileStatAt(fullTP, fiFull)
					}
					fullStatChecked = true
				}
				if !fullStatChecked || entry.fullStat == fullStat {
					rec = entry.toRecord(tp, false)
					seenPaths[cleanTP] = struct{}{}
				}
			}
		}
		if rec == nil {
			if !isFullTranscript && !fullStatChecked {
				if fiFull, ferr := os.Lstat(fullTP); ferr == nil &&
					!fssec.IsReparseOrSymlink(fiFull) && fiFull.Mode().IsRegular() {
					fullStat = adapters.SnapshotFileStatAt(fullTP, fiFull)
				}
			}
			br, berr := ensureBrainRoot()
			if berr != nil {
				if errors.Is(berr, os.ErrNotExist) {
					return nil, true, nil
				}
				return nil, false, nil
			}
			relTarget := filepath.Join(convName, ".system_generated", "logs", "transcript.jsonl")
			relFull := filepath.Join(convName, ".system_generated", "logs", "transcript_full.jsonl")
			if isFullTranscript {
				relTarget = relFull
			}
			var perr error
			rec, perr = a.parseSessionFileFromRoot(br, relTarget, relFull, tp, info, fullStat, logsDirInode, fromOrca, isFullTranscript, false)
			if !errors.Is(perr, os.ErrNotExist) {
				seenPaths[cleanTP] = struct{}{}
			}
			if perr != nil || rec == nil {
				continue
			}
		}
		rec.SessionID = convName
		if appDataDir != "" {
			rec.AppDataDir = filepath.Clean(appDataDir)
			rec.ExternalSource = externalSource
		}
		if meta, ok := metas[convName]; ok {
			selectedPath := selectWorkspacePathWithMatcher(meta.WorkspacePaths, pathMatcher)
			if selectedPath == "" {
				selectedPath = meta.ProjectPath
			}
			if selectedPath != "" && (strings.TrimSpace(rec.ProjectPath) == "" || !pathMatcher.Allowed(rec.ProjectPath)) {
				rec.ProjectPath = selectedPath
			}
			if meta.Title != "" {
				rec.Title = meta.Title
			}
			if meta.ParentID != "" || meta.NestingDepth > 0 {
				rec.IsAutomated = true
			}
			if meta.UpdatedAt > rec.UpdatedAt {
				rec.UpdatedAt = meta.UpdatedAt
			}
			latestMod := info.ModTime()
			if meta.UpdatedAt > latestMod.Unix() {
				latestMod = time.Unix(meta.UpdatedAt, 0)
			}
			if !rec.IsAutomated &&
				strings.Contains(strings.ToUpper(meta.Status), "RUNNING") &&
				now.Sub(latestMod) <= runningStaleWindow {
				rec.Status = "running"
				rec.LastError = ""
				rec.LastErrorAt = 0
			} else if !rec.IsAutomated &&
				(strings.Contains(strings.ToUpper(meta.Status), "ERROR") ||
					strings.Contains(strings.ToUpper(meta.Status), "FAILED")) {
				rec.Status = "error"
				if rec.LastError == "" {
					rec.LastError = "Agent interrupted"
				}
				if rec.LastErrorAt == 0 {
					rec.LastErrorAt = rec.UpdatedAt
				}
			}
		}
		if strings.TrimSpace(rec.ProjectPath) == "" || !pathMatcher.Allowed(rec.ProjectPath) {
			continue
		}
		out = append(out, *rec)
	}
	return out, true, nil
}

func openRegularUnderRoot(rootDir, filePath string) (*os.File, os.FileInfo, error) {
	rootClean := filepath.Clean(rootDir)
	rootReal, err := filepath.EvalSymlinks(rootClean)
	if err != nil {
		return nil, nil, err
	}
	cleanTarget := filepath.Clean(filePath)
	rel, err := filepath.Rel(rootClean, cleanTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		rel, err = filepath.Rel(rootReal, cleanTarget)
		if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return nil, nil, os.ErrPermission
		}
	}
	root, err := os.OpenRoot(rootReal)
	if err != nil {
		return nil, nil, err
	}
	defer root.Close()

	f, err := root.OpenFile(rel, openReadOnlyFlags, 0)
	if err != nil {
		return nil, nil, err
	}
	fi, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if !fi.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, fmt.Errorf("transcript path is not a regular file")
	}
	return f, fi, nil
}

func (a *Adapter) openRegularUnderBrain(filePath string) (*os.File, os.FileInfo, bool, error) {
	f, fi, err := openRegularUnderRoot(a.brainRoot, filePath)
	if err == nil {
		return f, fi, false, nil
	}
	if a.orcaSessionsRoot != "" {
		if of, ofi, oerr := openRegularUnderRoot(a.orcaSessionsRoot, filePath); oerr == nil {
			return of, ofi, true, nil
		}
	}
	return nil, nil, false, err
}

func (a *Adapter) statRegularUnderBrain(filePath string) adapters.FileStatSnapshot {
	f, fi, _, err := a.openRegularUnderBrain(filePath)
	if err != nil {
		return adapters.FileStatSnapshot{}
	}
	snap := adapters.SnapshotOpenFileStat(f, fi)
	_ = f.Close()
	return snap
}
