package agy

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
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

	primaryRoot := filepath.Dir(a.brainRoot)
	primaryDB := filepath.Join(primaryRoot, "conversation_summaries.db")
	out, primaryComplete, err := a.discoverBrainRoot(ctx, primaryRoot, a.brainRoot, primaryDB, allowedRoots, now, "", "", seenPaths)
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
		if !sub.IsDir() || sub.Type()&os.ModeSymlink != 0 || strings.HasPrefix(sub.Name(), ".") {
			continue
		}
		subDir := filepath.Join(a.orcaSessionsRoot, sub.Name())
		brainDir := filepath.Join(subDir, "brain")
		dbPath := filepath.Join(subDir, "conversation_summaries.db")
		recs, subComplete, derr := a.discoverBrainRoot(ctx, subDir, brainDir, dbPath, allowedRoots, now, subDir, "orca", seenPaths)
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
	if !brainInfo.IsDir() || brainInfo.Mode()&os.ModeSymlink != 0 {
		return nil, true, nil
	}
	entries, err := os.ReadDir(brainDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, true, nil
		}
		return nil, false, nil
	}
	metas := a.loadSummaryMetadata(ctx, summaryRootDir, dbPath)
	var out []adapters.SessionRecord
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		if !e.IsDir() || e.Type()&os.ModeSymlink != 0 || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		logsDir := filepath.Join(brainDir, e.Name(), ".system_generated", "logs")
		tp := filepath.Join(logsDir, "transcript.jsonl")
		if !adapters.IsUnderAnyRoot(tp, []string{brainDir}) {
			continue
		}
		info, err := os.Stat(tp)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				fullTP := filepath.Join(logsDir, "transcript_full.jsonl")
				if !adapters.IsUnderAnyRoot(fullTP, []string{brainDir}) {
					continue
				}
				info, err = os.Stat(fullTP)
				if err != nil {
					continue
				}
				tp = fullTP
			} else {
				continue
			}
		}
		rec, err := a.ParseSessionFile(tp)
		if !errors.Is(err, os.ErrNotExist) {
			seenPaths[filepath.Clean(tp)] = struct{}{}
		}
		if err != nil || rec == nil {
			continue
		}
		rec.SessionID = e.Name()
		if appDataDir != "" {
			rec.AppDataDir = filepath.Clean(appDataDir)
			rec.ExternalSource = externalSource
		}
		if meta, ok := metas[e.Name()]; ok {
			selectedPath := selectWorkspacePath(ctx, meta.WorkspacePaths, allowedRoots)
			if selectedPath == "" {
				selectedPath = meta.ProjectPath
			}
			if selectedPath != "" && (strings.TrimSpace(rec.ProjectPath) == "" || !adapters.IsProjectPathAllowedInContext(ctx, rec.ProjectPath, allowedRoots)) {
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
		if strings.TrimSpace(rec.ProjectPath) == "" || !adapters.IsProjectPathAllowedInContext(ctx, rec.ProjectPath, allowedRoots) {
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

	f, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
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
	_ = f.Close()
	return adapters.SnapshotFileStat(fi)
}
