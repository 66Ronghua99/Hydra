package rpcwiring

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/agent/secrets"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func (d *Dispatcher) dispatchMachineRead(action string, rawPayload json.RawMessage) (any, *protocol.RPCError, bool) {
	switch action {
	case protocol.ActionGetMachineSkillsStatus:
		sm := d.skillsManager()
		if sm == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "skills manager not configured"}, true
		}
		resp, err := sm.Status()
		if err != nil {
			return nil, toRPCError(err), true
		}
		return resp, nil, true

	case protocol.ActionGetMachineNetworkConfig:
		get := d.networkConfigGetter()
		if get == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "network config not configured"}, true
		}
		return get(), nil, true

	case protocol.ActionGetMachineConfig:
		mgr := d.machineConfigManager()
		if mgr == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "machine config manager not configured"}, true
		}
		return mgr.GetMachineConfig(), nil, true

	case protocol.ActionDiscoverCLIBinaries:
		mgr := d.machineConfigManager()
		if mgr == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "machine config manager not configured"}, true
		}
		var req protocol.DiscoverCLIBinariesRequest
		if len(rawPayload) > 0 && string(bytes.TrimSpace(rawPayload)) != "null" {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid discover_cli_binaries payload"}, true
			}
		}
		resp, rpcErr := mgr.DiscoverCLIBinaries(req)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		return resp, nil, true

	case protocol.ActionGetMachineCLIStatus:
		ci := d.cliInstallManager()
		if ci == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "CLI status manager not configured"}, true
		}
		var req protocol.GetMachineCLIStatusRequest
		if len(rawPayload) > 0 && string(bytes.TrimSpace(rawPayload)) != "null" {
			if err := json.Unmarshal(rawPayload, &req); err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid get_machine_cli_status payload"}, true
			}
		}
		resp, rpcErr := ci.GetStatus(context.Background(), req)
		if rpcErr != nil {
			return nil, rpcErr, true
		}
		return resp, nil, true

	case protocol.ActionListMachineAPIKeys:
		ks, _ := d.apiKeyStore()
		if ks == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "official API key store not configured"}, true
		}
		items, err := ks.List()
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		return &protocol.ListMachineAPIKeysResponse{
			MachineID: d.cfg.MachineID,
			Keys:      items,
		}, nil, true

	case protocol.ActionListClaudeProfiles:
		ps, _ := d.claudeProfilesStore()
		if ps == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "claude provider profiles not configured"}, true
		}
		activeID, profiles, presets, err := ps.List()
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
		}
		return &protocol.ListClaudeProfilesResponse{
			MachineID:       d.cfg.MachineID,
			ActiveProfileID: activeID,
			Profiles:        profiles,
			Presets:         presets,
		}, nil, true

	default:
		return nil, nil, false
	}
}

func (d *Dispatcher) dispatchMachineWrite(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError, bool) {
	switch env.Action {
	case protocol.ActionSetMachineMode:
		var p struct {
			Mode string `json:"mode"`
		}
		if err := json.Unmarshal(env.Payload, &p); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid mode payload"}, true
		}
		p.Mode = strings.TrimSpace(p.Mode)
		if p.Mode == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "mode is required"}, true
		}
		if err := d.guard.SetMode(p.Mode); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}, true
		}
		mode := d.guard.Mode()
		if mode == config.ModeReadOnly {
			if th := d.taskHub(); th != nil {
				th.AbortAllActiveRuns(ctx, "machine switched to read-only kill-switch mode")
			}
			if sp := d.sessionProvider(); sp != nil {
				sp.PauseAllPromptQueues(ctx, "Machine switched to read-only mode")
			}
			if ci := d.cliInstallManager(); ci != nil {
				ci.OnModeChange(mode)
			}
		}
		_ = d.EmitEvent(ctx, "machine.status", map[string]any{
			"machine_id": d.cfg.MachineID,
			"online":     true,
			"mode":       mode,
		})
		return map[string]any{"mode": mode}, nil, true

	case protocol.ActionSyncMachineSkills:
		sm := d.skillsManager()
		if sm == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "skills manager not configured"}, true
		}
		var req protocol.SyncMachineSkillsRequest
		if len(env.Payload) > 0 && string(bytes.TrimSpace(env.Payload)) != "null" {
			if err := json.Unmarshal(env.Payload, &req); err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid sync_machine_skills payload"}, true
			}
		}
		resp, err := sm.Sync(req.Agents)
		if err != nil {
			return nil, toRPCError(err), true
		}
		return resp, nil, true

	case protocol.ActionUninstallMachineSkills:
		sm := d.skillsManager()
		if sm == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "skills manager not configured"}, true
		}
		var req protocol.UninstallMachineSkillsRequest
		if len(env.Payload) > 0 && string(bytes.TrimSpace(env.Payload)) != "null" {
			if err := json.Unmarshal(env.Payload, &req); err != nil {
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid uninstall_machine_skills payload"}, true
			}
		}
		resp, err := sm.Uninstall(req.Agents)
		if err != nil {
			return nil, toRPCError(err), true
		}
		return resp, nil, true

	case protocol.ActionSelfUpdate:
		upd := d.selfUpdater()
		if upd == nil {
			d.guard.RecordAudit(protocol.ActionSelfUpdate, "rejected", "updater_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrUpdateNotSupported, Message: "self-updater not configured"}, true
		}
		var req protocol.SelfUpdateRequest
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionSelfUpdate, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid self_update payload"}, true
		}
		req.Channel = strings.TrimSpace(req.Channel)
		req.Version = strings.TrimSpace(req.Version)
		req.Commit = strings.TrimSpace(req.Commit)
		req.AssetURL = strings.TrimSpace(req.AssetURL)
		req.SHA256 = strings.TrimSpace(req.SHA256)
		if req.Channel == "" || req.Version == "" || req.AssetURL == "" || req.SHA256 == "" {
			d.guard.RecordAudit(protocol.ActionSelfUpdate, "failed", "missing_required_fields")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "channel, version, asset_url, and sha256 are required"}, true
		}
		if req.Channel != "release" && req.Channel != "dev" {
			d.guard.RecordAudit(protocol.ActionSelfUpdate, "failed", "invalid_channel="+req.Channel)
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "channel must be release or dev"}, true
		}
		res, err := upd.Apply(ctx, updater.ApplyParams{
			Channel:  req.Channel,
			Version:  req.Version,
			Commit:   req.Commit,
			AssetURL: req.AssetURL,
			SHA256:   req.SHA256,
		})
		if err != nil {
			switch {
			case errors.Is(err, updater.ErrInProgress):
				d.guard.RecordAudit(protocol.ActionSelfUpdate, "rejected", fmt.Sprintf("in_progress version=%s", req.Version))
				return nil, &protocol.RPCError{Code: protocol.ErrUpdateInProgress, Message: err.Error()}, true
			case errors.Is(err, updater.ErrNotSupported):
				d.guard.RecordAudit(protocol.ActionSelfUpdate, "rejected", fmt.Sprintf("not_supported version=%s", req.Version))
				return nil, &protocol.RPCError{Code: protocol.ErrUpdateNotSupported, Message: err.Error()}, true
			default:
				d.guard.RecordAudit(protocol.ActionSelfUpdate, "failed", fmt.Sprintf("version=%s err=%s", req.Version, err.Error()))
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
			}
		}
		d.guard.RecordAudit(protocol.ActionSelfUpdate, "ok", fmt.Sprintf("previous=%s target=%s commit=%s sha256=%s", res.PreviousVersion, res.TargetVersion, req.Commit, req.SHA256))
		return &protocol.SelfUpdateResponse{
			Status:          res.Status,
			PreviousVersion: res.PreviousVersion,
			TargetVersion:   res.TargetVersion,
		}, nil, true

	case protocol.ActionSetMachineNetworkConfig:
		set := d.networkConfigSetter()
		if set == nil {
			d.guard.RecordAudit(protocol.ActionSetMachineNetworkConfig, "rejected", "network_config_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "network config not configured"}, true
		}
		var req protocol.SetMachineNetworkConfigPayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionSetMachineNetworkConfig, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid set_machine_network_config payload"}, true
		}
		view, rpcErr := set(req)
		if rpcErr != nil {
			maskedProxy, _ := updater.RedactProxyURL(req.ProxyURL)
			safeErr := sysconfig.RedactSecretFromText(rpcErr.Message, req.ProxyURL)
			safeRPCErr := &protocol.RPCError{Code: rpcErr.Code, Message: safeErr}
			d.guard.RecordAudit(
				protocol.ActionSetMachineNetworkConfig,
				"failed",
				sysconfig.FormatNetworkAuditDetail(req.Mode, maskedProxy, req.MirrorURL, req.ApplyToRuntimes, safeErr),
			)
			return nil, safeRPCErr, true
		}
		maskedProxy, _ := updater.RedactProxyURL(view.ProxyURL)
		d.guard.RecordAudit(
			protocol.ActionSetMachineNetworkConfig,
			"ok",
			sysconfig.FormatNetworkAuditDetail(view.Mode, maskedProxy, view.MirrorURL, view.ApplyToRuntimes, ""),
		)
		if ci := d.cliInstallManager(); ci != nil {
			ci.InvalidateCache()
		}
		return view, nil, true

	case protocol.ActionUpdateMachineConfig:
		mgr := d.machineConfigManager()
		if mgr == nil {
			d.guard.RecordAudit(protocol.ActionUpdateMachineConfig, "rejected", "machine_config_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "machine config manager not configured"}, true
		}
		var req protocol.UpdateMachineConfigPayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionUpdateMachineConfig, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid update_machine_config payload"}, true
		}
		resp, rpcErr := mgr.UpdateMachineConfig(ctx, req)
		if rpcErr != nil {
			d.guard.RecordAudit(protocol.ActionUpdateMachineConfig, "failed", fmt.Sprintf("code=%s", rpcErr.Code))
			return nil, rpcErr, true
		}
		d.SetMachineName(resp.Config.MachineName)
		if ci := d.cliInstallManager(); ci != nil {
			ci.InvalidateCache()
		}
		d.guard.RecordAudit(
			protocol.ActionUpdateMachineConfig,
			"ok",
			fmt.Sprintf("machine_name_changed=%t roots_count=%d enabled_clis=%s broad_root_confirmed=%t",
				req.MachineName != nil,
				len(resp.Config.AllowedRoots),
				strings.Join(resp.Config.EnabledCLIs, ","),
				req.ConfirmBroadRoot,
			),
		)
		_ = d.EmitEvent(ctx, "machine.status", map[string]any{
			"machine_id": d.cfg.MachineID,
			"online":     true,
			"mode":       d.guard.Mode(),
			"name":       resp.Config.MachineName,
		})
		_ = d.EmitEvent(ctx, protocol.EventMachineConfigUpdated, protocol.MachineConfigUpdatedEvent{
			MachineID:               resp.Config.MachineID,
			MachineName:             resp.Config.MachineName,
			AllowedRoots:            resp.Config.AllowedRoots,
			EnabledCLIs:             resp.Config.EnabledCLIs,
			UnrestrictedRootWarning: resp.Config.UnrestrictedRootWarning,
		})
		return resp, nil, true

	case protocol.ActionCreateProjectDir:
		var req protocol.CreateProjectDirPayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionCreateProjectDir, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid create_project_dir payload"}, true
		}
		resp, rpcErr := sysconfig.CreateProjectDir(ctx, d.guard, req)
		if rpcErr != nil {
			d.guard.RecordAudit(protocol.ActionCreateProjectDir, "failed", fmt.Sprintf("code=%s init_git=%t", rpcErr.Code, req.InitGit))
			return nil, rpcErr, true
		}
		d.guard.RecordAudit(
			protocol.ActionCreateProjectDir,
			"ok",
			fmt.Sprintf("created=%s init_git=%t is_git_repo=%t", resp.Name, req.InitGit, resp.IsGitRepo),
		)
		return resp, nil, true

	case protocol.ActionInstallMachineCLI:
		ci := d.cliInstallManager()
		if ci == nil {
			d.guard.RecordAudit(protocol.ActionInstallMachineCLI, "rejected", "cli_installer_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "CLI install manager not configured"}, true
		}
		var req protocol.InstallMachineCLIPayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionInstallMachineCLI, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid install_machine_cli payload"}, true
		}
		resp, rpcErr := ci.StartInstall(req)
		if rpcErr != nil {
			d.guard.RecordAudit(protocol.ActionInstallMachineCLI, "rejected", fmt.Sprintf("cli=%s action=%s code=%s", strings.TrimSpace(req.CLI), strings.TrimSpace(req.Action), rpcErr.Code))
			return nil, rpcErr, true
		}
		return resp, nil, true

	case protocol.ActionCancelMachineCLIInstall:
		ci := d.cliInstallManager()
		if ci == nil {
			d.guard.RecordAudit(protocol.ActionCancelMachineCLIInstall, "rejected", "cli_installer_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "CLI install manager not configured"}, true
		}
		var req protocol.CancelMachineCLIInstallPayload
		if len(env.Payload) > 0 && string(bytes.TrimSpace(env.Payload)) != "null" {
			if err := json.Unmarshal(env.Payload, &req); err != nil {
				d.guard.RecordAudit(protocol.ActionCancelMachineCLIInstall, "failed", "invalid_payload")
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid cancel_machine_cli_install payload"}, true
			}
		}
		resp, rpcErr := ci.CancelInstall(req)
		if rpcErr != nil {
			d.guard.RecordAudit(protocol.ActionCancelMachineCLIInstall, "failed", fmt.Sprintf("code=%s", rpcErr.Code))
			return nil, rpcErr, true
		}
		return resp, nil, true

	case protocol.ActionRestartMachineAgent:
		upd := d.selfUpdater()
		restarter, ok := upd.(ServiceRestarter)
		if !ok || restarter == nil {
			d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "restarter_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "managed service restart is not configured"}, true
		}
		var req protocol.RestartMachineAgentPayload
		if len(env.Payload) > 0 && string(bytes.TrimSpace(env.Payload)) != "null" {
			if err := json.Unmarshal(env.Payload, &req); err != nil {
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "failed", "invalid_payload")
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid restart_machine_agent payload"}, true
			}
		}
		reason, reasonErr := validateRestartReason(req.Reason)
		if reasonErr != nil {
			d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "failed", "invalid_reason")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: reasonErr.Error()}, true
		}
		if d.guard.Mode() == config.ModeReadOnly {
			d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "readonly_mode")
			return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}, true
		}
		cfgPath := ""
		cfgBackupPath := ""
		if mgr := d.machineConfigManager(); mgr != nil {
			cfgPath = mgr.ConfigPath()
			if cfgPath != "" {
				cfgBackupPath = cfgPath + ".bak"
			}
		}
		activeSessions := d.currentActiveSessionCount()
		res, err := restarter.ScheduleServiceRestart(ctx, updater.ServiceRestartParams{
			Delay:            updater.DefaultRestartDelay,
			ConfigPath:       cfgPath,
			ConfigBackupPath: cfgBackupPath,
			Reason:           reason,
		})
		if err != nil {
			switch {
			case errors.Is(err, updater.ErrInProgress):
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "update_in_progress")
				return nil, &protocol.RPCError{Code: protocol.ErrUpdateInProgress, Message: err.Error()}, true
			case errors.Is(err, updater.ErrRestartCooldown):
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "restart_cooldown")
				return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: err.Error()}, true
			case errors.Is(err, updater.ErrNotSupported):
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "not_supported")
				return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: err.Error()}, true
			default:
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "failed", err.Error())
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}, true
			}
		}
		d.guard.RecordAudit(
			protocol.ActionRestartMachineAgent,
			"ok",
			fmt.Sprintf("strategy=%s delay_sec=%d active_sessions=%d reason=%q", res.Strategy, res.DelaySec, activeSessions, reason),
		)
		return &protocol.RestartMachineAgentResponse{
			Status:   res.Status,
			Strategy: res.Strategy,
			DelaySec: res.DelaySec,
		}, nil, true

	case protocol.ActionSetMachineAPIKey:
		ks, recycleIdle := d.apiKeyStore()
		if ks == nil {
			d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "rejected", "api_key_store_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "official API key store not configured"}, true
		}
		var req protocol.SetMachineAPIKeyPayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid set_machine_api_key payload"}, true
		}
		safeKey := sanitizeAPIKeyAuditField(req.EnvKey)
		if d.guard.Mode() == config.ModeReadOnly {
			d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "rejected", fmt.Sprintf("readonly_mode env_key=%s", safeKey))
			return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}, true
		}
		item, err := ks.Set(req.EnvKey, req.Value)
		if err != nil {
			code := protocol.ErrInternal
			if errors.Is(err, secrets.ErrInvalidInput) {
				code = protocol.ErrBadRequest
			}
			safeMsg := sysconfig.RedactSecretFromText(err.Error(), req.Value)
			if trimmed := strings.TrimSpace(req.Value); trimmed != "" && trimmed != req.Value {
				safeMsg = sysconfig.RedactSecretFromText(safeMsg, trimmed)
			}
			d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "failed", fmt.Sprintf("env_key=%s code=%s", safeKey, code))
			return nil, &protocol.RPCError{Code: code, Message: safeMsg}, true
		}
		if recycleIdle != nil {
			for _, cli := range item.Consumers {
				_, _ = recycleIdle(ctx, cli)
			}
		}
		d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "ok", fmt.Sprintf("env_key=%s masked=%s", item.EnvKey, item.MaskedHint))
		return &protocol.SetMachineAPIKeyResponse{
			OK:   true,
			Item: item,
		}, nil, true

	case protocol.ActionDeleteMachineAPIKey:
		ks, recycleIdle := d.apiKeyStore()
		if ks == nil {
			d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "rejected", "api_key_store_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "official API key store not configured"}, true
		}
		var req protocol.DeleteMachineAPIKeyPayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid delete_machine_api_key payload"}, true
		}
		safeKey := sanitizeAPIKeyAuditField(req.EnvKey)
		if d.guard.Mode() == config.ModeReadOnly {
			d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "rejected", fmt.Sprintf("readonly_mode env_key=%s", safeKey))
			return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}, true
		}
		item, err := ks.Delete(req.EnvKey)
		if err != nil {
			code := protocol.ErrInternal
			if errors.Is(err, secrets.ErrInvalidInput) {
				code = protocol.ErrBadRequest
			}
			d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "failed", fmt.Sprintf("action=delete env_key=%s code=%s", safeKey, code))
			return nil, &protocol.RPCError{Code: code, Message: err.Error()}, true
		}
		if recycleIdle != nil {
			for _, cli := range item.Consumers {
				_, _ = recycleIdle(ctx, cli)
			}
		}
		d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "ok", fmt.Sprintf("action=delete env_key=%s source=%s", item.EnvKey, item.Source))
		return &protocol.DeleteMachineAPIKeyResponse{
			OK:   true,
			Item: item,
		}, nil, true

	case protocol.ActionUpsertClaudeProfile:
		ps, recycleIdle := d.claudeProfilesStore()
		if ps == nil {
			d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "rejected", "claude_profiles_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "claude provider profiles not configured"}, true
		}
		var req protocol.UpsertClaudeProfilePayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid upsert_claude_profile payload"}, true
		}
		safeID := sanitizeAPIKeyAuditField(req.ID)
		if d.guard.Mode() == config.ModeReadOnly {
			d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
			return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}, true
		}
		activeID, view, profiles, err := ps.Upsert(req)
		if err != nil {
			code := protocol.ErrInternal
			switch {
			case errors.Is(err, secrets.ErrInvalidInput):
				code = protocol.ErrBadRequest
			case errors.Is(err, secrets.ErrConflict):
				code = protocol.ErrConflict
			}
			safeMsg := sysconfig.RedactSecretFromText(err.Error(), req.AuthToken)
			if trimmed := strings.TrimSpace(req.AuthToken); trimmed != "" && trimmed != req.AuthToken {
				safeMsg = sysconfig.RedactSecretFromText(safeMsg, trimmed)
			}
			d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
			return nil, &protocol.RPCError{Code: code, Message: safeMsg}, true
		}
		if recycleIdle != nil {
			_, _ = recycleIdle(ctx, "claude")
		}
		d.guard.RecordAudit(
			protocol.ActionUpsertClaudeProfile,
			"ok",
			fmt.Sprintf("id=%s base_url=%s auth_mode=%s token_masked=%s activate=%t", view.ID, view.BaseURL, view.AuthMode, view.TokenMasked, req.Activate),
		)
		return &protocol.UpsertClaudeProfileResponse{
			OK:              true,
			ActiveProfileID: activeID,
			Profile:         view,
			Profiles:        profiles,
		}, nil, true

	case protocol.ActionDeleteClaudeProfile:
		ps, recycleIdle := d.claudeProfilesStore()
		if ps == nil {
			d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "rejected", "claude_profiles_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "claude provider profiles not configured"}, true
		}
		var req protocol.DeleteClaudeProfilePayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid delete_claude_profile payload"}, true
		}
		safeID := sanitizeAPIKeyAuditField(req.ID)
		if d.guard.Mode() == config.ModeReadOnly {
			d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
			return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}, true
		}
		activeID, profiles, err := ps.Delete(req.ID)
		if err != nil {
			code := protocol.ErrInternal
			switch {
			case errors.Is(err, secrets.ErrInvalidInput):
				code = protocol.ErrBadRequest
			case errors.Is(err, secrets.ErrNotFound):
				code = protocol.ErrNotFound
			}
			d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
			return nil, &protocol.RPCError{Code: code, Message: err.Error()}, true
		}
		if recycleIdle != nil {
			_, _ = recycleIdle(ctx, "claude")
		}
		d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "ok", fmt.Sprintf("id=%s active=%s", safeID, activeID))
		return &protocol.DeleteClaudeProfileResponse{
			OK:              true,
			ActiveProfileID: activeID,
			Profiles:        profiles,
		}, nil, true

	case protocol.ActionActivateClaudeProfile:
		ps, recycleIdle := d.claudeProfilesStore()
		if ps == nil {
			d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "rejected", "claude_profiles_not_configured")
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "claude provider profiles not configured"}, true
		}
		var req protocol.ActivateClaudeProfilePayload
		if err := json.Unmarshal(env.Payload, &req); err != nil {
			d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "failed", "invalid_payload")
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "invalid activate_claude_profile payload"}, true
		}
		safeID := sanitizeAPIKeyAuditField(req.ID)
		if d.guard.Mode() == config.ModeReadOnly {
			d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
			return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}, true
		}
		activeID, profiles, err := ps.Activate(req.ID)
		if err != nil {
			code := protocol.ErrInternal
			switch {
			case errors.Is(err, secrets.ErrInvalidInput):
				code = protocol.ErrBadRequest
			case errors.Is(err, secrets.ErrNotFound):
				code = protocol.ErrNotFound
			}
			d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
			return nil, &protocol.RPCError{Code: code, Message: err.Error()}, true
		}
		if recycleIdle != nil {
			_, _ = recycleIdle(ctx, "claude")
		}
		d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "ok", fmt.Sprintf("id=%s", activeID))
		return &protocol.ActivateClaudeProfileResponse{
			OK:              true,
			ActiveProfileID: activeID,
			Profiles:        profiles,
		}, nil, true

	default:
		return nil, nil, false
	}
}

func validateRestartReason(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if utf8.RuneCountInString(trimmed) > 128 {
		return "", fmt.Errorf("reason must be at most 128 characters")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("reason must not contain control characters")
		}
	}
	return trimmed, nil
}

func sanitizeAPIKeyAuditField(raw string) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == ' ' || r == '\t' {
			return -1
		}
		return r
	}, strings.TrimSpace(raw))
	if cleaned == "" {
		return "<empty>"
	}
	if len(cleaned) > 64 {
		return cleaned[:64]
	}
	return cleaned
}
