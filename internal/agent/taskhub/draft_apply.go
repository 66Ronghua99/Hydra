package taskhub

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"gopkg.in/yaml.v3"
)

func (m *Manager) invalidateRegCache(scopeRoot string) {
	m.regCacheMu.Lock()
	if scopeRoot == "" {
		clear(m.regCache)
	} else {
		delete(m.regCache, scopeRoot)
	}
	m.regCacheMu.Unlock()
}

// ApplyTaskHubDraft performs live pre-write re-validation, atomically merges new task_types
// and writes new bot directories with rollback on failure, honors the strict TrustBots red line
// (default false; trusts ONLY newly created valid bots when explicitly true), and dispatches
// tasks or topological TaskGroups.
func (m *Manager) ApplyTaskHubDraft(ctx context.Context, req protocol.ApplyTaskHubDraftRequest, actor string) (*protocol.ApplyTaskHubDraftResponse, error) {
	if err := m.checkWritable(); err != nil {
		return nil, err
	}
	jobID := strings.TrimSpace(req.JobID)
	if jobID == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "job_id is required"}
	}
	if strings.TrimSpace(actor) == "" {
		actor = "owner"
	}

	now := m.nowFunc().Unix()
	var (
		mode      string
		scopeRoot string
		preview   *protocol.TaskHubDraftPreview
		applying  protocol.TaskHubDraftJob
	)

	// 1. Per-job atomic phase guard prevents concurrent double-click apply.
	m.mu.Lock()
	rec, ok := m.draftJobs[jobID]
	if !ok {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrNotFound, Message: fmt.Sprintf("draft job %q not found", jobID)}
	}
	if rec.job.AppliedAt > 0 {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "draft already applied"}
	}
	if rec.job.Phase == protocol.TaskHubDraftPhaseApplying {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "draft apply already in progress"}
	}
	if rec.job.Status != protocol.TaskHubDraftStatusCompleted || rec.job.Preview == nil {
		m.mu.Unlock()
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("draft job %q is in status %q and cannot be applied", jobID, rec.job.Status)}
	}
	rec.job.Phase = protocol.TaskHubDraftPhaseApplying
	rec.job.UpdatedAt = now
	mode = rec.job.Mode
	scopeRoot = rec.job.ScopeRoot
	fullCopy := cloneTaskHubDraftJob(rec.job, true)
	preview = fullCopy.Preview
	applying = cloneTaskHubDraftJob(rec.job, false)
	m.mu.Unlock()

	m.emitDraftJobEvent(applying, false)

	revertApplying := func(val *protocol.TaskHubDraftValidation, err error) (*protocol.ApplyTaskHubDraftResponse, error) {
		var readySnap protocol.TaskHubDraftJob
		var shouldEmit bool
		m.mu.Lock()
		if cur, exists := m.draftJobs[jobID]; exists && cur.job.Phase == protocol.TaskHubDraftPhaseApplying {
			cur.job.Phase = protocol.TaskHubDraftPhaseReady
			cur.job.UpdatedAt = m.nowFunc().Unix()
			if val != nil {
				cur.job.Validation = val
				populateDraftSummaryMetadata(&cur.job, cur.job.Preview, val)
			}
			readySnap = cloneTaskHubDraftJob(cur.job, false)
			shouldEmit = true
		}
		m.mu.Unlock()
		if shouldEmit {
			m.emitDraftJobEvent(readySnap, false)
		}
		return nil, err
	}

	// 2. Re-verify scope allowlist and symlink safety, serialize per-scope apply writes,
	//    then run live validation against current disk state.
	canonScope, _, err := m.validateDraftScope(scopeRoot)
	if err != nil {
		return revertApplying(nil, err)
	}
	unlockScope := m.lockTaskGroup("draft-apply:" + canonScope)
	defer unlockScope()

	m.invalidateRegCache(canonScope)
	val, err := m.validateDraftPreview(canonScope, mode, preview)
	if err != nil {
		return revertApplying(nil, err)
	}
	if !val.Valid {
		msg := "draft validation failed"
		if len(val.Errors) > 0 {
			msg = "draft validation failed: " + strings.Join(val.Errors, "; ")
		}
		return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: msg})
	}

	result := protocol.TaskHubDraftApplyResult{
		ScopeRoot: canonScope,
	}

	// 3. Atomic file write + rollback for bot/workflow drafts.
	var (
		targetDir          string
		taskTypesExisted   bool
		taskTypesOrigBytes []byte
		taskTypesWritten   bool
		createdBotDirs     []string
		createdBotIDs      []string
		writtenTaskTypes   []string
	)
	rollbackFiles := func() {
		for _, dir := range createdBotDirs {
			_ = os.RemoveAll(dir)
		}
		if taskTypesWritten && targetDir != "" {
			if taskTypesExisted {
				_, _ = writeFileNoSymlink(targetDir, "task-types.yaml", taskTypesOrigBytes, true)
			} else {
				_ = os.Remove(filepath.Join(targetDir, "task-types.yaml"))
			}
		}
		if targetDir != "" {
			m.invalidateRegCache(canonScope)
		}
	}

	needsConfigWrite := len(preview.Bots) > 0
	if !needsConfigWrite {
		for _, tt := range preview.TaskTypes {
			if !tt.ReusedExisting {
				needsConfigWrite = true
				break
			}
		}
	}

	if needsConfigWrite {
		if canonScope == "" {
			targetDir = m.opts.GlobalDir
		} else {
			projRel, rErr := resolveProjectBotConfigRelDir(canonScope)
			if rErr != nil {
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: rErr.Error()})
			}
			if projRel == "" {
				projRel = ".hydra"
			}
			targetDir = filepath.Join(canonScope, projRel)
		}
		if info, lErr := os.Lstat(targetDir); lErr == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("refusing to write into symlinked directory %q", targetDir)})
			}
			if !info.IsDir() {
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("config target %q is not a directory", targetDir)})
			}
		} else if !os.IsNotExist(lErr) {
			return revertApplying(val, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: lErr.Error()})
		}
		if err := os.MkdirAll(targetDir, 0o700); err != nil {
			return revertApplying(val, &protocol.RPCError{Code: protocol.ErrInternal, Message: fmt.Sprintf("create config dir: %v", err)})
		}

		// 3a. Safely append new task_types without overwriting any existing keys.
		var newTypes []protocol.DraftTaskTypeSpec
		for _, dt := range preview.TaskTypes {
			if !dt.ReusedExisting {
				newTypes = append(newTypes, dt)
			}
		}
		if len(newTypes) > 0 {
			var ttf TaskTypesFile
			orig, rErr := readFileNoSymlink(targetDir, "task-types.yaml", maxConfigFileBytes)
			if rErr != nil {
				if !os.IsNotExist(rErr) {
					return revertApplying(val, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: rErr.Error()})
				}
				ttf = TaskTypesFile{
					Version: 1,
					Types:   make(map[string]TaskTypeSpec),
				}
			} else {
				taskTypesExisted = true
				taskTypesOrigBytes = orig
				if err := yaml.Unmarshal(orig, &ttf); err != nil {
					return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("parse existing task-types.yaml: %v", err)})
				}
				if ttf.Version == 0 {
					ttf.Version = 1
				}
				if ttf.Types == nil {
					ttf.Types = make(map[string]TaskTypeSpec)
				}
			}
			for _, dt := range newTypes {
				if _, exists := ttf.Types[dt.Name]; exists {
					return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("task_type %q already exists on disk", dt.Name)})
				}
				ttf.Types[dt.Name] = draftTaskTypeToSpec(dt, canonScope)
				writtenTaskTypes = append(writtenTaskTypes, dt.Name)
			}
			outBytes, mErr := yaml.Marshal(ttf)
			if mErr != nil {
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrInternal, Message: fmt.Sprintf("marshal task-types.yaml: %v", mErr)})
			}
			if len(outBytes) > maxConfigFileBytes {
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "merged task-types.yaml exceeds 512 KiB size limit"})
			}
			if _, wErr := writeFileNoSymlink(targetDir, "task-types.yaml", outBytes, true); wErr != nil {
				return revertApplying(val, mapDraftWriteErr(wErr))
			}
			taskTypesWritten = true
		}

		// 3b. Atomically write each new Bot directory with overwrite=false.
		for _, db := range preview.Bots {
			spec := draftBotToSpec(db, canonScope)
			yamlBytes, mErr := yaml.Marshal(spec)
			if mErr != nil {
				rollbackFiles()
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrInternal, Message: fmt.Sprintf("marshal bot %q: %v", db.ID, mErr)})
			}
			if len(yamlBytes) > maxConfigFileBytes {
				rollbackFiles()
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("bot %q bot.yaml exceeds 512 KiB limit", db.ID)})
			}
			botRelDir := filepath.Join("bots", db.ID)
			botAbsDir := filepath.Join(targetDir, botRelDir)

			written, wErr := writeFileNoSymlink(targetDir, filepath.Join(botRelDir, "bot.yaml"), yamlBytes, false)
			if wErr != nil {
				rollbackFiles()
				return revertApplying(val, mapDraftWriteErr(wErr))
			}
			if !written {
				rollbackFiles()
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("bot %q already exists on disk", db.ID)})
			}
			createdBotDirs = append(createdBotDirs, botAbsDir)
			createdBotIDs = append(createdBotIDs, db.ID)

			soulWritten, sErr := writeFileNoSymlink(targetDir, filepath.Join(botRelDir, "SOUL.md"), []byte(db.SoulMD+"\n"), false)
			if sErr != nil {
				rollbackFiles()
				return revertApplying(val, mapDraftWriteErr(sErr))
			}
			if !soulWritten {
				rollbackFiles()
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("bot %q SOUL.md already exists on disk", db.ID)})
			}

			memContent := strings.TrimSpace(db.MemoryMD)
			if memContent == "" {
				memContent = fmt.Sprintf("# %s Memory\n\nRecord reusable workspace conventions and lessons here.\n", db.Name)
			} else {
				memContent += "\n"
			}
			memWritten, memErr := writeFileNoSymlink(targetDir, filepath.Join(botRelDir, "MEMORY.md"), []byte(memContent), false)
			if memErr != nil {
				rollbackFiles()
				return revertApplying(val, mapDraftWriteErr(memErr))
			}
			if !memWritten {
				rollbackFiles()
				return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("bot %q MEMORY.md already exists on disk", db.ID)})
			}
		}

		if canonScope != "" {
			m.RegisterProject(canonScope)
		}
		// Force reload from disk so ConfigHash is computed strictly from persisted files.
		m.invalidateRegCache(canonScope)
		sort.Strings(writtenTaskTypes)
		result.WrittenTaskTypes = writtenTaskTypes
		result.CreatedBotIDs = createdBotIDs
	}

	// 4. Bot Trust Red Line: default false; if explicitly true, trust ONLY newly created valid bots.
	if req.TrustBots && len(createdBotIDs) > 0 {
		reg, rErr := m.loadRegistryForScope(canonScope)
		if rErr == nil {
			rep := ValidateRegistry(reg, m.cfg)
			for _, bid := range createdBotIDs {
				b, exists := reg.Bots[bid]
				if !exists || rep.BotErrs[bid] != "" || b.ConfigHash == "" {
					continue
				}
				if uErr := m.store.UpsertBotTrust(ctx, BotTrustRecord{
					ScopeRoot:   b.ScopeRoot,
					BotID:       b.ID,
					TrustedHash: b.ConfigHash,
					Enabled:     b.DefaultEnabled(),
					TrustedBy:   actor,
					TrustedAt:   m.nowFunc().Unix(),
				}); uErr == nil {
					result.TrustedBotIDs = append(result.TrustedBotIDs, bid)
					m.mu.Lock()
					delete(m.untrustedAlert, b.ScopeRoot+"|"+b.ID)
					m.mu.Unlock()
				}
			}
		}
	}

	// 5. Dispatch single Task or topological TaskGroup when applicable.
	dispatchKickoff := true
	if req.DispatchKickoff != nil {
		dispatchKickoff = *req.DispatchKickoff
	}
	if mode == protocol.TaskHubDraftModeTask {
		dispatchKickoff = true
	}

	if dispatchKickoff && preview.Task != nil {
		created, cErr := m.CreateTask(ctx, protocol.CreateTaskRequest{
			Type:            preview.Task.Type,
			Title:           preview.Task.Title,
			ProjectRoot:     canonScope,
			TargetBotID:     preview.Task.TargetBotID,
			Fields:          preview.Task.Fields,
			BodyMD:          preview.Task.BodyMD,
			DependsOn:       preview.Task.DependsOn,
			DependsMode:     preview.Task.DependsMode,
			PermissionGrant: preview.Task.PermissionGrant,
			RuntimeOverride: preview.Task.RuntimeOverride,
		}, actor)
		if cErr != nil {
			if needsConfigWrite && len(result.TrustedBotIDs) == 0 {
				rollbackFiles()
			}
			return revertApplying(val, cErr)
		}
		result.CreatedTaskIDs = append(result.CreatedTaskIDs, created.ID)
	} else if dispatchKickoff && preview.TaskGroup != nil {
		tgSpec := preview.TaskGroup
		order, dagErr := topologicalOrderDraftTasks(tgSpec.Tasks)
		if dagErr != nil {
			if needsConfigWrite && len(result.TrustedBotIDs) == 0 {
				rollbackFiles()
			}
			return revertApplying(val, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: dagErr.Error()})
		}
		tg, tgErr := m.CreateTaskGroup(ctx, protocol.CreateTaskGroupRequest{
			ProjectRoot: canonScope,
			Title:       tgSpec.Title,
			Description: tgSpec.Description,
			Context:     tgSpec.Context,
			BotLimits:   tgSpec.BotLimits,
			Draft:       false,
		}, actor)
		if tgErr != nil {
			if needsConfigWrite && len(result.TrustedBotIDs) == 0 {
				rollbackFiles()
			}
			return revertApplying(val, tgErr)
		}
		result.CreatedTaskGroupID = tg.ID
		refToTaskID := make(map[string]string, len(tgSpec.Tasks))
		for _, idx := range order {
			item := tgSpec.Tasks[idx]
			resolvedDeps := make([]string, 0, len(item.DependsOn))
			for _, dep := range item.DependsOn {
				if realID, ok := refToTaskID[dep]; ok {
					resolvedDeps = append(resolvedDeps, realID)
				} else {
					resolvedDeps = append(resolvedDeps, dep)
				}
			}
			created, cErr := m.CreateTask(ctx, protocol.CreateTaskRequest{
				Type:            item.Type,
				Title:           item.Title,
				ProjectRoot:     canonScope,
				TaskGroupID:     tg.ID,
				TargetBotID:     item.TargetBotID,
				Fields:          item.Fields,
				BodyMD:          item.BodyMD,
				DependsOn:       resolvedDeps,
				DependsMode:     item.DependsMode,
				PermissionGrant: item.PermissionGrant,
				RuntimeOverride: item.RuntimeOverride,
			}, actor)
			if cErr != nil {
				return revertApplying(val, cErr)
			}
			if item.RefID != "" {
				refToTaskID[item.RefID] = created.ID
			}
			result.CreatedTaskIDs = append(result.CreatedTaskIDs, created.ID)
		}
	}

	// 6. Commit applied state and emit events.
	appliedAt := m.nowFunc().Unix()
	var fullJob protocol.TaskHubDraftJob
	var eventJob protocol.TaskHubDraftJob
	resCopy := result

	m.mu.Lock()
	if cur, exists := m.draftJobs[jobID]; exists {
		cur.job.AppliedAt = appliedAt
		cur.job.Phase = protocol.TaskHubDraftPhaseApplied
		cur.job.UpdatedAt = appliedAt
		cur.job.Validation = val
		cur.job.ApplyResult = &resCopy
		populateDraftSummaryMetadata(&cur.job, cur.job.Preview, val)
		fullJob = cloneTaskHubDraftJob(cur.job, true)
		eventJob = cloneTaskHubDraftJob(cur.job, false)
	}
	m.mu.Unlock()

	if needsConfigWrite {
		m.emitEvent(protocol.EventBotRegistryUpdated, map[string]any{"scope_root": canonScope})
	}
	m.emitDraftJobEvent(eventJob, false)
	m.triggerSchedule()

	return &protocol.ApplyTaskHubDraftResponse{
		OK:     true,
		Job:    fullJob,
		Result: result,
	}, nil
}

func mapDraftWriteErr(err error) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	if strings.Contains(strings.ToLower(msg), "symlink") || strings.Contains(strings.ToLower(msg), "invalid relative path") {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: msg}
	}
	return &protocol.RPCError{Code: protocol.ErrInternal, Message: msg}
}
