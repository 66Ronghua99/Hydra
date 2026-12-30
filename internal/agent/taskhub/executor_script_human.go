package taskhub

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

func (m *Manager) resolveRawHydraBinPath() string {
	lookFn := m.opts.LookPath
	if lookFn == nil {
		lookFn = exec.LookPath
	}
	if p, err := lookFn("hydra"); err == nil && strings.TrimSpace(p) != "" {
		return strings.TrimSpace(p)
	}
	for _, dir := range m.cliFallbackSearchDirs() {
		if strings.TrimSpace(dir) == "" {
			continue
		}
		candidate := filepath.Join(dir, "hydra")
		if goruntime.GOOS == "windows" {
			candidate += ".exe"
		}
		if abs, err := filepath.Abs(candidate); err == nil {
			candidate = abs
		} else {
			candidate = filepath.Clean(candidate)
		}
		if strings.ContainsAny(candidate, "\n\r\x00") {
			continue
		}
		if procutil.IsRunnableBinary(candidate) {
			return candidate
		}
	}
	return "hydra"
}

func verifyAndResolveScriptFile(bot BotSpec) (string, error) {
	if bot.Script == nil || strings.TrimSpace(bot.Script.File) == "" {
		return "", nil
	}
	if strings.TrimSpace(bot.DirPath) == "" {
		return "", fmt.Errorf("bot %q missing directory path for script.file", bot.ID)
	}
	scriptRel, err := validateScriptRelativePath(bot.Script.File)
	if err != nil {
		return "", err
	}
	liveBytes, err := readFileNoSymlink(bot.DirPath, scriptRel, maxScriptFileBytes)
	if err != nil {
		return "", fmt.Errorf("verify script.file %q: %w", scriptRel, err)
	}
	expectedSum := sha256.Sum256([]byte(bot.ScriptContent))
	liveSum := sha256.Sum256(liveBytes)
	if subtle.ConstantTimeCompare(expectedSum[:], liveSum[:]) != 1 {
		return "", fmt.Errorf("script.file %q changed on disk since trust verification (re-trust bot required)", scriptRel)
	}
	resolvedBase, err := filepath.EvalSymlinks(bot.DirPath)
	if err != nil {
		return "", fmt.Errorf("resolve bot directory: %w", err)
	}
	return filepath.Join(filepath.Clean(resolvedBase), scriptRel), nil
}

func buildScriptCommand(bot BotSpec, scriptAbs string) (*exec.Cmd, error) {
	return buildScriptCommandForOS(goruntime.GOOS, bot, scriptAbs)
}

func buildScriptCommandForOS(goos string, bot BotSpec, scriptAbs string) (*exec.Cmd, error) {
	if bot.Script == nil {
		return nil, fmt.Errorf("bot %q missing script config", bot.ID)
	}
	if cmdStr := strings.TrimSpace(bot.Script.Cmd); cmdStr != "" {
		if goos == "windows" {
			cmd := exec.Command("cmd", "/D", "/C", cmdStr)
			procutil.ConfigureNoWindow(cmd)
			return cmd, nil
		}
		return exec.Command("/bin/sh", "-c", cmdStr), nil
	}
	if scriptAbs == "" {
		return nil, fmt.Errorf("bot %q missing both script.cmd and script.file", bot.ID)
	}
	if goos == "windows" {
		return procutil.PrepareCommand(scriptAbs, nil, procutil.LaunchOptions{AllowCmdFallback: true})
	}
	info, err := os.Stat(scriptAbs)
	if err != nil {
		return nil, err
	}
	if info.Mode()&0o111 != 0 {
		return exec.Command(scriptAbs), nil
	}
	return exec.Command("/bin/sh", scriptAbs), nil
}

var scriptRunContextEnvKeys = []string{
	// Run-scoped variables replaced per script execution.
	"HYDRA_RUN_TOKEN",
	"HYDRA_RUN_TOKEN_FILE",
	"HYDRA_TOKEN_FILE",
	"HYDRA_RUN_SOCK",
	"HYDRA_SOCK",
	"HYDRA_TASK_ID",
	"HYDRA_TASK_TYPE",
	"HYDRA_TASK_TITLE",
	"HYDRA_TASK_JSON",
	"HYDRA_FIELDS_JSON",
	"HYDRA_WORKSPACE_DIR",
	"HYDRA_BIN",
}

func (m *Manager) buildScriptEnv(task Task, workDir, tokenFile string) ([]string, error) {
	return m.buildScriptEnvFrom(os.Environ(), task, workDir, tokenFile)
}

func (m *Manager) buildScriptEnvFrom(baseEnv []string, task Task, workDir, tokenFile string) ([]string, error) {
	fields := task.Fields
	if fields == nil {
		fields = map[string]any{}
	}
	fieldsBytes, err := json.Marshal(fields)
	if err != nil {
		return nil, fmt.Errorf("marshal HYDRA_FIELDS_JSON: %w", err)
	}
	taskJSONObj := map[string]any{
		"id":            task.ID,
		"root_id":       task.RootID,
		"parent_id":     task.ParentID,
		"type":          task.Type,
		"title":         task.Title,
		"project_root":  task.ProjectRoot,
		"task_group_id": task.TaskGroupID,
		"fields":        fields,
		"body_md":       task.BodyMD,
	}
	taskBytes, err := json.Marshal(taskJSONObj)
	if err != nil {
		return nil, fmt.Errorf("marshal HYDRA_TASK_JSON: %w", err)
	}

	runSock := m.opts.RunSockPath
	if runSock == "" {
		runSock = m.opts.SockPath
	}
	hydraBin := m.resolveRawHydraBinPath()

	// Strip host secrets (canonical case-insensitive sanitizer) and stale run context
	// case-insensitively on all OSes, then merge per-run HYDRA_* overrides cleanly via procutil.
	stripped := procutil.StripEnvKeysWithCase(tailscale.SanitizedSubprocessEnv(baseEnv), true, scriptRunContextEnvKeys...)
	overrides := []string{
		"HYDRA_TASK_ID=" + task.ID,
		"HYDRA_TASK_TYPE=" + task.Type,
		"HYDRA_TASK_TITLE=" + task.Title,
		"HYDRA_TASK_JSON=" + string(taskBytes),
		"HYDRA_FIELDS_JSON=" + string(fieldsBytes),
		"HYDRA_WORKSPACE_DIR=" + workDir,
		"HYDRA_RUN_SOCK=" + runSock,
		"HYDRA_SOCK=" + runSock,
		"HYDRA_TOKEN_FILE=" + tokenFile,
		"HYDRA_RUN_TOKEN_FILE=" + tokenFile,
		"HYDRA_BIN=" + hydraBin,
	}
	return procutil.MergeEnv(stripped, overrides), nil
}

func (m *Manager) launchScriptRun(
	ctx context.Context,
	runCtx context.Context,
	task Task,
	run TaskRun,
	bot BotSpec,
	eff EffectivePolicy,
	rc *RunTokenContext,
	wtPath, branchName string,
	wtInherited bool,
) {
	persistCtx := context.WithoutCancel(ctx)
	_ = m.store.UpdateRunDetails(persistCtx, run.ID, BotKindScript, "", wtPath, branchName, wtInherited)
	_ = m.store.UpdateTaskRunBinding(persistCtx, task.ID, run.ID, "", branchName, BotKindScript)
	if updated, err := m.store.GetTask(persistCtx, task.ID); err == nil {
		m.emitTaskUpdated(*updated)
	}

	scriptAbs, err := verifyAndResolveScriptFile(bot)
	if err != nil {
		m.failRunAndMaybeRetry(ctx, task, run, bot, err.Error())
		return
	}
	cmd, err := buildScriptCommand(bot, scriptAbs)
	if err != nil {
		m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("prepare script command: %v", err))
		return
	}
	cmd.Dir = rc.WorkDir
	env, err := m.buildScriptEnv(task, rc.WorkDir, rc.TokenFile)
	if err != nil {
		m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("prepare script env: %v", err))
		return
	}
	cmd.Env = env

	var outBuf tailBuffer
	outBuf.limit = maxScriptOutputBytes
	cmd.Stdout = &outBuf
	cmd.Stderr = &outBuf

	start := time.Now()
	pg, err := procutil.StartProcessGroup(cmd)
	if err != nil {
		m.failRunAndMaybeRetry(ctx, task, run, bot, fmt.Sprintf("start script process: %v", err))
		return
	}
	defer pg.Close()

	waitCh := make(chan error, 1)
	go func() {
		waitCh <- cmd.Wait()
	}()

	var waitErr error
	timedOut := false
	cancelled := false
	select {
	case waitErr = <-waitCh:
	case <-runCtx.Done():
		timedOut = errors.Is(runCtx.Err(), context.DeadlineExceeded)
		cancelled = !timedOut
		_ = pg.Kill()
		waitErr = <-waitCh
	}
	durationMs := time.Since(start).Milliseconds()
	outputTail := strings.TrimSpace(outBuf.String())

	if m.isShuttingDown() {
		return
	}

	m.mu.Lock()
	stillActive := m.runsByID[run.ID] == rc && rc.State == runStateActive
	m.mu.Unlock()
	if !stillActive {
		// Script already finalized via CLI (`hydra task complete`) or run was cancelled externally.
		return
	}

	exitCode := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			exitCode = exitErr.ExitCode()
		} else {
			exitCode = -1
		}
	}

	evDetail := map[string]any{
		"exit_code":   exitCode,
		"duration_ms": durationMs,
		"timed_out":   timedOut,
	}
	if outputTail != "" {
		evDetail["output_tail"] = truncateUTF8(outputTail, 3500)
	}
	evSummary := fmt.Sprintf("Script exited with code %d (%dms)", exitCode, durationMs)
	if timedOut {
		evSummary = fmt.Sprintf("Script timed out after %ds", eff.TimeoutSec)
	}
	if ev, evErr := m.store.AppendEvent(persistCtx, TaskEvent{
		TaskID:  task.ID,
		RunID:   run.ID,
		Kind:    "lifecycle",
		Summary: evSummary,
		Detail:  evDetail,
	}); evErr == nil && ev != nil {
		m.emitEvent(protocol.EventTaskEventAppended, ev)
	}

	if cancelled {
		m.releaseBranchWorktreeIfClean(persistCtx, task.ID, run.ID)
		_ = m.store.FinishRun(persistCtx, run.ID, RunStatusCancelled, "script cancelled")
		m.revokeRun(run.ID, false)
		return
	}
	if timedOut {
		m.failRunAndMaybeRetryWithStatus(ctx, task, run, bot, RunStatusInterrupted, true, fmt.Sprintf("script exceeded timeout (%ds)", eff.TimeoutSec))
		return
	}
	if waitErr != nil {
		reason := fmt.Sprintf("script exited with code %d", exitCode)
		if outputTail != "" {
			reason += ": " + truncateUTF8(outputTail, 400)
		}
		m.failRunAndMaybeRetry(ctx, task, run, bot, reason)
		return
	}

	// If the script explicitly escalated to Needs You via `hydra task ask`, finish the
	// run row BEFORE releasing the concurrency slot and token file so observers never
	// race on a stale "running" row.
	if curTask, tErr := m.store.GetTask(persistCtx, task.ID); tErr == nil && curTask != nil && curTask.Status == TaskStatusNeedsYou {
		m.releaseBranchWorktreeIfClean(persistCtx, task.ID, run.ID)
		_ = m.store.FinishRun(persistCtx, run.ID, RunStatusInterrupted, "script paused on task ask")
		m.revokeRun(run.ID, false)
		return
	}

	silentIfNoEmit := bot.Script != nil && bot.Script.SilentIfNoEmit
	if silentIfNoEmit {
		stagedCount, _ := m.store.CountStagedChildrenByParent(persistCtx, task.ID)
		if stagedCount == 0 {
			m.mu.Lock()
			if m.runsByID[run.ID] == rc && rc.State == runStateActive {
				rc.SilentCompletion = true
			}
			m.mu.Unlock()
		}
	}

	summary := "Script completed cleanly"
	if outputTail != "" {
		lines := strings.Split(outputTail, "\n")
		for i := len(lines) - 1; i >= 0; i-- {
			if ln := strings.TrimSpace(lines[i]); ln != "" {
				summary = truncateUTF8(ln, 240)
				break
			}
		}
	}
	var deliverables map[string]string
	if outputTail != "" {
		deliverables = map[string]string{"output_tail": truncateUTF8(outputTail, 2000)}
	}
	if _, _, compErr := m.CompleteRun(ctx, rc, summary, deliverables); compErr != nil {
		m.mu.Lock()
		stillActiveAfter := m.runsByID[run.ID] == rc && rc.State == runStateActive
		m.mu.Unlock()
		if stillActiveAfter {
			m.failRunAndMaybeRetry(ctx, task, run, bot, compErr.Error())
		}
	}
}

func (m *Manager) launchHumanRun(ctx context.Context, task Task, run TaskRun, bot BotSpec, eff EffectivePolicy) {
	persistCtx := context.WithoutCancel(ctx)
	_ = m.store.UpdateRunDetails(persistCtx, run.ID, BotKindHuman, "", "", "", false)
	_ = m.store.UpdateTaskRunBinding(persistCtx, task.ID, run.ID, "", "", BotKindHuman)

	formFields := make(map[string]protocol.TaskFieldSchema)
	if bot.Form != nil {
		for fn, fs := range bot.Form.Fields {
			formFields[fn] = protocol.TaskFieldSchema{
				Type:        fs.Type,
				Required:    fs.Required,
				Default:     fs.Default,
				Values:      append([]string(nil), fs.Values...),
				Description: fs.Description,
			}
		}
	}

	prompt := ""
	if bot.Form != nil {
		prompt = strings.TrimSpace(bot.Form.Prompt)
	}
	if prompt == "" {
		prompt = fmt.Sprintf("Human input required for %q (%s)", task.Title, task.Type)
	}

	askCtx := map[string]any{
		"bot_id":        bot.ID,
		"bot_name":      bot.Name,
		"form_fields":   formFields,
		"allowed_emits": append([]string(nil), bot.Emits...),
		"input_fields":  task.Fields,
		"task_title":    task.Title,
		"task_body":     task.BodyMD,
	}

	// Human steps hold no live subprocess or concurrency lock while waiting in Needs You.
	// Finish the launching run row cleanly (matching AskKindApprovalComplete semantics) so
	// agent-server restarts never falsely interrupt an open human_form task.
	_ = m.store.FinishRun(persistCtx, run.ID, RunStatusCompleted, "")
	ok, err := m.store.UpdateTaskResultIfStatus(persistCtx, task.ID, TaskStatusRunning, TaskStatusNeedsYou, "", nil)
	if err != nil || !ok {
		return
	}

	ask, askErr := m.store.CreateAsk(persistCtx, TaskAsk{
		TaskID:  task.ID,
		RunID:   run.ID,
		Kind:    AskKindHumanForm,
		Prompt:  prompt,
		Options: []string{"Submit", "Cancel"},
		Context: askCtx,
	})
	if askErr != nil {
		_, _ = m.store.UpdateTaskResultIfStatus(persistCtx, task.ID, TaskStatusNeedsYou, TaskStatusFailed, fmt.Sprintf("create human_form ask: %v", askErr), nil)
		if updated, uErr := m.store.GetTask(persistCtx, task.ID); uErr == nil {
			m.emitTaskUpdated(*updated)
		}
		return
	}

	_, _ = m.store.AppendEvent(persistCtx, TaskEvent{
		TaskID:  task.ID,
		RunID:   run.ID,
		Kind:    "ask",
		Summary: fmt.Sprintf("Awaiting human form (%s): %s", bot.ID, truncateUTF8(prompt, 160)),
		Detail:  map[string]any{"ask_id": ask.ID, "bot_id": bot.ID, "allowed_emits": bot.Emits},
	})

	if updated, uErr := m.store.GetTask(persistCtx, task.ID); uErr == nil {
		m.emitTaskUpdated(*updated)
		m.emitAskOpened(*updated, *ask, eff.NotifyOwner)
	}
}

func (m *Manager) resolveHumanFormAskLocked(
	ctx context.Context,
	existingAsk *TaskAsk,
	req protocol.ResolveTaskAskRequest,
	resolvedBy string,
) (*Task, error) {
	if existingAsk.Status != AskStatusOpen {
		return nil, &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "ask is already resolved"}
	}
	task, err := m.store.GetTask(ctx, existingAsk.TaskID)
	if err != nil {
		return nil, mapStoreErr(err)
	}

	decision := strings.ToLower(strings.TrimSpace(req.Decision))
	if decision == "cancel" || decision == "reject" {
		if _, err := m.store.ResolveAsk(ctx, req.AskID, resolvedBy, map[string]any{
			"decision": decision,
			"note":     req.Note,
		}); err != nil {
			return nil, mapStoreErr(err)
		}
		_, _ = m.store.AppendEvent(ctx, TaskEvent{
			TaskID:  task.ID,
			RunID:   existingAsk.RunID,
			Kind:    "ask",
			Summary: fmt.Sprintf("Owner resolved human_form: %s", decision),
			Detail:  map[string]any{"decision": decision, "note": req.Note},
		})
		return m.CancelTask(ctx, task.ID, req.Note)
	}
	if decision != "submit" && decision != "approve" {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("invalid decision %q for human_form ask (expected submit | approve | reject | cancel)", req.Decision),
		}
	}

	botID, _ := existingAsk.Context["bot_id"].(string)
	if strings.TrimSpace(botID) == "" {
		botID = strings.TrimSpace(task.AssignedBotID)
	}
	reg, bot, _, err := m.resolveBotForTask(ctx, task.ProjectRoot, task.Type, botID)
	if err != nil {
		return nil, err
	}
	if bot == nil || bot.EffectiveKind() != BotKindHuman || bot.Form == nil {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrNotFound,
			Message: fmt.Sprintf("human bot %q is no longer configured", botID),
		}
	}

	// Fail-closed trust re-verification: if bot.yaml was modified or untrusted after the ask opened,
	// refuse submission until the Owner re-trusts the bot.
	trustStatus, _ := m.trustStateForBot(ctx, *bot)
	if trustStatus != TrustStatusTrusted {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrUnauthorized,
			Message: fmt.Sprintf("human bot %q is %s (re-trust required before submitting form)", bot.ID, trustStatus),
		}
	}

	// Determine and strictly whitelist target emit_type against live bot.Emits AND any
	// snapshot allowlist recorded in existingAsk.Context["allowed_emits"].
	emitType := strings.TrimSpace(req.EmitType)
	if emitType == "" {
		if len(bot.Emits) == 1 {
			emitType = bot.Emits[0]
		} else {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: fmt.Sprintf("emit_type is required when human bot %q declares multiple emits targets (%s)", bot.ID, strings.Join(bot.Emits, ", ")),
			}
		}
	}
	allowedEmits := make(map[string]bool, len(bot.Emits))
	for _, e := range bot.Emits {
		allowedEmits[e] = true
	}
	if !allowedEmits[emitType] {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: fmt.Sprintf("emit_type %q is not in bot %q allowed emits (%s)", emitType, bot.ID, strings.Join(bot.Emits, ", ")),
		}
	}
	if askAllowedRaw, hasAskAllowed := existingAsk.Context["allowed_emits"]; hasAskAllowed && askAllowedRaw != nil {
		askAllowed := extractContextStringList(askAllowedRaw)
		matched := false
		for _, ae := range askAllowed {
			if ae == emitType {
				matched = true
				break
			}
		}
		if !matched {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: fmt.Sprintf("emit_type %q is not in ask allowed_emits (%s)", emitType, strings.Join(askAllowed, ", ")),
			}
		}
	}

	// Strictly reject undeclared form fields (preventing callers from overwriting upstream task
	// fields such as branch/repo/target) and enforce JSON-safe values before schema validation.
	for k, v := range req.Fields {
		if _, declared := bot.Form.Fields[k]; !declared {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: fmt.Sprintf("field %q is not declared in human form for bot %q", k, bot.ID),
			}
		}
		if err := validateJSONSafeValue(v); err != nil {
			return nil, &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: fmt.Sprintf("field %q: %v", k, err),
			}
		}
	}

	// Validate submitted form fields strictly against bot.Form.Fields before mutating state.
	formSpec := TaskTypeSpec{
		Name:   bot.ID + ".form",
		Fields: bot.Form.Fields,
	}
	validatedFormFields, err := ValidateTaskFields(formSpec, req.Fields)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
	}

	// Merge upstream task fields + submitted form fields (human fields override upstream on conflict).
	mergedFields := make(map[string]any, len(task.Fields)+len(validatedFormFields))
	for k, v := range task.Fields {
		mergedFields[k] = v
	}
	for k, v := range validatedFormFields {
		mergedFields[k] = v
	}

	if emitType != DefaultTaskTypeFinish {
		targetSpec, ok := reg.TaskTypes[emitType]
		if !ok {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("unknown target task type %q", emitType)}
		}
		var groupCtx map[string]any
		if task.TaskGroupID != "" {
			if tg, gErr := m.store.GetTaskGroup(ctx, task.TaskGroupID); gErr == nil && tg != nil && tg.ProjectRoot == task.ProjectRoot {
				groupCtx = tg.Context
			}
		}
		if _, err := ValidateTaskFields(targetSpec, inheritGroupContextFields(targetSpec, mergedFields, groupCtx)); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
		}

		// Stage downstream child BEFORE resolving the ask so hop/queue errors never strand the ask.
		baseMaxHops := bot.Budget.MaxHops
		if baseMaxHops <= 0 {
			baseMaxHops = defaultMaxHops
		}
		extraHops := task.ExtraHops
		if extraHops < 0 {
			extraHops = 0
		}
		syntheticRC := &RunTokenContext{
			RunID:        existingAsk.RunID,
			TaskID:       task.ID,
			BotID:        bot.ID,
			ScopeRoot:    bot.ScopeRoot,
			RootID:       task.RootID,
			HopCount:     task.HopCount,
			MaxHops:      baseMaxHops + extraHops,
			CanEmit:      true,
			AllowedEmits: allowedEmits,
			CanNotify:    true,
			ProjectRoot:  task.ProjectRoot,
			State:        runStateActive,
		}
		bodyMD := task.BodyMD
		if trimmedNote := strings.TrimSpace(req.Note); trimmedNote != "" {
			if strings.TrimSpace(bodyMD) != "" {
				bodyMD += "\n\n"
			}
			bodyMD += "Human note: " + trimmedNote
		}
		if _, stageErr := m.StageEmit(ctx, syntheticRC, protocol.CreateTaskRequest{
			Type:        emitType,
			Title:       task.Title,
			ProjectRoot: task.ProjectRoot,
			Fields:      mergedFields,
			BodyMD:      bodyMD,
		}); stageErr != nil {
			return nil, stageErr
		}
	}

	if _, err := m.store.ResolveAsk(ctx, req.AskID, resolvedBy, map[string]any{
		"decision":  decision,
		"note":      req.Note,
		"emit_type": emitType,
		"fields":    validatedFormFields,
	}); err != nil {
		_ = m.store.CancelStagedChildren(ctx, task.ID)
		return nil, mapStoreErr(err)
	}

	_, _ = m.store.AppendEvent(ctx, TaskEvent{
		TaskID:  task.ID,
		RunID:   existingAsk.RunID,
		Kind:    "ask",
		Summary: fmt.Sprintf("Owner submitted human_form -> %s", emitType),
		Detail: map[string]any{
			"decision":  decision,
			"emit_type": emitType,
			"note":      req.Note,
		},
	})

	summary := strings.TrimSpace(req.Note)
	if summary == "" {
		summary = fmt.Sprintf("Human form submitted (%s -> %s)", bot.ID, emitType)
	}
	deliverables := map[string]string{
		"emit_type": emitType,
	}
	m.finalizeTaskCompleted(ctx, task.ID, existingAsk.RunID, TaskStatusNeedsYou, summary, deliverables)

	updated, err := m.store.GetTask(ctx, task.ID)
	if err != nil {
		return nil, mapStoreErr(err)
	}
	return updated, nil
}

func extractContextStringList(raw any) []string {
	switch v := raw.(type) {
	case []string:
		out := make([]string, 0, len(v))
		for _, s := range v {
			if trimmed := strings.TrimSpace(s); trimmed != "" {
				out = append(out, trimmed)
			}
		}
		return out
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok {
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					out = append(out, trimmed)
				}
			}
		}
		return out
	default:
		return nil
	}
}
