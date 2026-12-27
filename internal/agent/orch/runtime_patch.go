package orch

import (
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// RuntimePatchPolicy abstracts the ControlGuard policy checks enforced while
// constructing autonomous runtime ConfigPatches (*guard.Guard implements this).
type RuntimePatchPolicy interface {
	AllowFullAccess(agentType string) bool
	ValidateModel(agentType, model string) *protocol.RPCError
	ValidateAgentMode(agentType, mode string) *protocol.RPCError
}

var _ RuntimePatchPolicy = (*guard.Guard)(nil)

// RuntimePatchInput describes the desired autonomous runtime parameters before
// applying guard validation, read-only downgrades, and privileged agent_mode stripping.
type RuntimePatchInput struct {
	CLI            string
	CLIPermission  string
	Model          string
	Effort         string
	AgentMode      string
	ForceReadOnly  bool
	AdditionalDirs []string
	Policy         RuntimePatchPolicy
}

// BuildRuntimeConfigPatch builds a hardened runtime.ConfigPatch routed to the
// dedicated Bot broker with consistent permission, auto-approval, and privileged
// agent_mode enforcement for both TaskHub Bots and Coworkers.
func BuildRuntimeConfigPatch(in RuntimePatchInput) runtime.ConfigPatch {
	patch := runtime.ConfigPatch{
		UseBotBroker:   true,
		AdditionalDirs: in.AdditionalDirs,
	}

	cli := strings.TrimSpace(in.CLI)
	if model := strings.TrimSpace(in.Model); model != "" {
		if in.Policy == nil || in.Policy.ValidateModel(cli, model) == nil {
			patch.Model = &model
		}
	}
	if effort := in.Effort; effort != "" {
		if guard.ValidateEffort(effort) == nil {
			patch.Effort = &effort
		}
	}
	if agentMode := strings.TrimSpace(in.AgentMode); agentMode != "" {
		if in.Policy == nil || in.Policy.ValidateAgentMode(cli, agentMode) == nil {
			patch.AgentMode = &agentMode
		}
	}

	stripPrivilegedMode := func() {
		if patch.AgentMode != nil && clidesc.IsPrivilegedAgentMode(cli, *patch.AgentMode) {
			patch.AgentMode = nil
		}
	}

	if in.ForceReadOnly {
		roPerm := protocol.PermissionModeReadOnly
		patch.PermissionMode = &roPerm
		patch.AutoApproveTools = false
		patch.ToolApprovalMode = runtime.ToolApprovalNone
		stripPrivilegedMode()
		return patch
	}

	switch strings.TrimSpace(in.CLIPermission) {
	case protocol.PermissionModeReadOnly:
		roPerm := protocol.PermissionModeReadOnly
		patch.PermissionMode = &roPerm
		patch.AutoApproveTools = false
		patch.ToolApprovalMode = runtime.ToolApprovalNone
		stripPrivilegedMode()
	case protocol.PermissionModeFullAccess:
		if in.Policy == nil || in.Policy.AllowFullAccess(cli) {
			full := protocol.PermissionModeFullAccess
			patch.PermissionMode = &full
			patch.AutoApproveTools = true
			patch.ToolApprovalMode = runtime.ToolApprovalAll
		} else {
			def := protocol.PermissionModeDefault
			patch.PermissionMode = &def
			patch.AutoApproveTools = false
			patch.ToolApprovalMode = runtime.ToolApprovalNone
			stripPrivilegedMode()
		}
	case protocol.PermissionModeWorkspaceWrite:
		ws := protocol.PermissionModeWorkspaceWrite
		patch.PermissionMode = &ws
		patch.AutoApproveTools = true
		patch.ToolApprovalMode = runtime.ToolApprovalAll
	default:
		def := protocol.PermissionModeDefault
		patch.PermissionMode = &def
	}
	return patch
}
