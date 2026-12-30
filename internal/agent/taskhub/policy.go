package taskhub

import (
	"fmt"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type EffectivePolicy struct {
	CLI                string
	Model              string
	Effort             string
	AgentMode          string
	CLIPermission      string
	WorkspaceMode      string
	EmitTasks          bool
	NotifyOwner        bool
	ApprovalOnStart    bool
	ApprovalOnComplete bool
	TimeoutSec         int
}

func workspaceRank(mode string) (int, bool) {
	switch mode {
	case WorkspaceNone:
		return 0, true
	case WorkspaceReadOnly:
		return 1, true
	case WorkspaceInheritWorktree:
		return 2, true
	case WorkspaceWorktree:
		return 3, true
	case WorkspaceBranchWorktree:
		return 4, true
	case WorkspaceDirect:
		return 5, true
	default:
		return -1, false
	}
}

func cliPermRank(perm string) (int, bool) {
	switch perm {
	case CLIPermReadOnly:
		return 0, true
	case CLIPermDefault:
		return 1, true
	case CLIPermWorkspaceWrite:
		return 2, true
	case CLIPermFullAccess:
		return 3, true
	default:
		return -1, false
	}
}

func applyTaskPermissionGrant(
	eff *EffectivePolicy,
	grant *protocol.TaskPermissionGrant,
	botWSRank, botPermRank int,
	allowWS, allowPerm, allowEmit bool,
) error {
	if grant == nil {
		return nil
	}
	if allowWS && grant.WorkspaceMode != "" {
		gr, ok := workspaceRank(grant.WorkspaceMode)
		if !ok {
			return fmt.Errorf("invalid task workspace_mode %q", grant.WorkspaceMode)
		}
		if gr > botWSRank {
			return fmt.Errorf("task workspace_mode %q exceeds bot ceiling %q", grant.WorkspaceMode, eff.WorkspaceMode)
		}
		eff.WorkspaceMode = grant.WorkspaceMode
	}
	if allowPerm && grant.CLIPermission != "" {
		pr, ok := cliPermRank(grant.CLIPermission)
		if !ok {
			return fmt.Errorf("invalid task cli_permission %q", grant.CLIPermission)
		}
		if pr > botPermRank {
			return fmt.Errorf("task cli_permission %q exceeds bot ceiling %q", grant.CLIPermission, eff.CLIPermission)
		}
		eff.CLIPermission = grant.CLIPermission
	}
	if allowEmit && grant.EmitTasks != nil {
		if *grant.EmitTasks && !eff.EmitTasks {
			return fmt.Errorf("task grant cannot enable emit_tasks when bot disallows it")
		}
		eff.EmitTasks = *grant.EmitTasks
	}
	if grant.ApprovalOnStart != nil {
		if !*grant.ApprovalOnStart && eff.ApprovalOnStart {
			return fmt.Errorf("task grant cannot disable bot approval.on_start")
		}
		eff.ApprovalOnStart = *grant.ApprovalOnStart
	}
	if grant.ApprovalOnComplete != nil {
		if !*grant.ApprovalOnComplete && eff.ApprovalOnComplete {
			return fmt.Errorf("task grant cannot disable bot approval.on_complete")
		}
		eff.ApprovalOnComplete = *grant.ApprovalOnComplete
	}
	return nil
}

// ResolveEffectivePolicy computes Machine ∩ Bot ∩ Task permissions.
// Any attempt by a Task grant to widen capabilities beyond the Bot ceiling or Machine policy
// fails explicitly with an error.
func ResolveEffectivePolicy(
	cfg *config.Config,
	bot BotSpec,
	grant *protocol.TaskPermissionGrant,
	override *protocol.TaskRuntimeOverride,
) (EffectivePolicy, error) {
	kind := bot.EffectiveKind()
	if kind == BotKindHuman {
		eff := EffectivePolicy{
			CLI:                BotKindHuman,
			CLIPermission:      CLIPermReadOnly,
			WorkspaceMode:      WorkspaceNone,
			EmitTasks:          true,
			NotifyOwner:        true,
			ApprovalOnStart:    bot.Permissions.Approval.OnStart,
			ApprovalOnComplete: bot.Permissions.Approval.OnComplete,
			TimeoutSec:         0,
		}
		if err := applyTaskPermissionGrant(&eff, grant, 0, 0, false, false, false); err != nil {
			return EffectivePolicy{}, err
		}
		return eff, nil
	}

	if kind == BotKindScript {
		timeoutSec := defaultScriptTimeoutSec
		if bot.Script != nil && bot.Script.TimeoutSec > 0 {
			timeoutSec = bot.Script.TimeoutSec
		}
		if timeoutSec > maxScriptTimeoutSec {
			timeoutSec = maxScriptTimeoutSec
		}
		eff := EffectivePolicy{
			CLI:                BotKindScript,
			CLIPermission:      strings.TrimSpace(bot.Permissions.CLIPermission),
			WorkspaceMode:      strings.TrimSpace(bot.Workspace.Mode),
			EmitTasks:          bot.Permissions.Actions.EmitTasks || len(bot.Emits) > 0,
			NotifyOwner:        bot.Permissions.Actions.NotifyOwner,
			ApprovalOnStart:    bot.Permissions.Approval.OnStart,
			ApprovalOnComplete: bot.Permissions.Approval.OnComplete,
			TimeoutSec:         timeoutSec,
		}
		if eff.CLIPermission == "" {
			eff.CLIPermission = CLIPermDefault
		}
		if eff.WorkspaceMode == "" {
			eff.WorkspaceMode = WorkspaceReadOnly
		}
		botWSRank, ok := workspaceRank(eff.WorkspaceMode)
		if !ok {
			return EffectivePolicy{}, fmt.Errorf("invalid bot workspace mode %q", eff.WorkspaceMode)
		}
		if err := applyTaskPermissionGrant(&eff, grant, botWSRank, 0, true, false, true); err != nil {
			return EffectivePolicy{}, err
		}
		return eff, nil
	}

	cli := strings.TrimSpace(bot.Runtime.CLI)
	if cli == "" {
		return EffectivePolicy{}, fmt.Errorf("bot %q has empty runtime.cli", bot.ID)
	}
	if cfg != nil {
		enabled := false
		for _, c := range cfg.EnabledCLIs {
			if strings.TrimSpace(c) == cli {
				enabled = true
				break
			}
		}
		if !enabled {
			return EffectivePolicy{}, fmt.Errorf("cli %q is not enabled on this machine", cli)
		}
	}

	eff := EffectivePolicy{
		CLI:                cli,
		Model:              strings.TrimSpace(bot.Runtime.Model),
		Effort:             strings.TrimSpace(bot.Runtime.Effort),
		AgentMode:          strings.TrimSpace(bot.Runtime.AgentMode),
		CLIPermission:      strings.TrimSpace(bot.Permissions.CLIPermission),
		WorkspaceMode:      strings.TrimSpace(bot.Workspace.Mode),
		EmitTasks:          bot.Permissions.Actions.EmitTasks,
		NotifyOwner:        bot.Permissions.Actions.NotifyOwner,
		ApprovalOnStart:    bot.Permissions.Approval.OnStart,
		ApprovalOnComplete: bot.Permissions.Approval.OnComplete,
		TimeoutSec:         bot.Runtime.TimeoutSec,
	}
	if eff.TimeoutSec <= 0 {
		eff.TimeoutSec = 1800
	}
	if eff.CLIPermission == "" {
		eff.CLIPermission = "default"
	}
	if eff.WorkspaceMode == "" {
		eff.WorkspaceMode = WorkspaceReadOnly
	}

	botWSRank, ok := workspaceRank(eff.WorkspaceMode)
	if !ok {
		return EffectivePolicy{}, fmt.Errorf("invalid bot workspace mode %q", eff.WorkspaceMode)
	}
	botPermRank, ok := cliPermRank(eff.CLIPermission)
	if !ok {
		return EffectivePolicy{}, fmt.Errorf("invalid bot cli_permission %q", eff.CLIPermission)
	}

	if err := applyTaskPermissionGrant(&eff, grant, botWSRank, botPermRank, true, true, true); err != nil {
		return EffectivePolicy{}, err
	}

	// WorkspaceNone has no repository workspace and caps permissions at "default"
	// (never elevating "read-only" to "default").
	// WorkspaceReadOnly and WorkspaceInheritWorktree never permit "full-access".
	if eff.WorkspaceMode == WorkspaceNone {
		defaultRank, _ := cliPermRank(CLIPermDefault)
		if curRank, ok := cliPermRank(eff.CLIPermission); ok && curRank > defaultRank {
			eff.CLIPermission = CLIPermDefault
		}
	}
	if (eff.WorkspaceMode == WorkspaceReadOnly || eff.WorkspaceMode == WorkspaceInheritWorktree) &&
		eff.CLIPermission == CLIPermFullAccess {
		eff.CLIPermission = CLIPermDefault
	}

	if override != nil {
		if m := strings.TrimSpace(override.Model); m != "" {
			if strings.ContainsAny(m, "\x00\r\n") || len(m) > 256 {
				return EffectivePolicy{}, fmt.Errorf("invalid runtime override model identifier")
			}
			eff.Model = m
		}
		if e := strings.TrimSpace(override.Effort); e != "" {
			if rpcErr := guard.ValidateEffort(e); rpcErr != nil {
				return EffectivePolicy{}, fmt.Errorf("invalid runtime override effort %q: %s", e, rpcErr.Message)
			}
			eff.Effort = e
		}
	}

	if cfg != nil {
		pol := cfg.CLIPolicies[cli]
		if eff.CLIPermission == "full-access" && !pol.AllowFullAccess {
			return EffectivePolicy{}, fmt.Errorf("cli_permission=full-access forbidden by machine cli_policies[%q]", cli)
		}
		if eff.AgentMode != "" && clidesc.IsPrivilegedAgentMode(cli, eff.AgentMode) && !pol.AllowFullAccess {
			return EffectivePolicy{}, fmt.Errorf("agent_mode %q forbidden when allow_full_access=false", eff.AgentMode)
		}
		if eff.Model != "" && len(pol.AllowedModels) > 0 {
			allowed := false
			for _, am := range pol.AllowedModels {
				if am == eff.Model {
					allowed = true
					break
				}
			}
			if !allowed {
				return EffectivePolicy{}, fmt.Errorf("model %q forbidden by machine cli_policies[%q].allowed_models", eff.Model, cli)
			}
		}
	}

	return eff, nil
}
