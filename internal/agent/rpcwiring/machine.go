package rpcwiring

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/secrets"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

func registerAuditedWrite[Req, Resp any](
	d *Dispatcher,
	r client.WriteRegistrar,
	action string,
	timeout time.Duration,
	optional bool,
	preCheck func() *protocol.RPCError,
	fn func(ctx context.Context, req Req) (Resp, *protocol.RPCError),
) {
	r.RegisterSignedWrite(action, timeout, func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		if preCheck != nil {
			if rpcErr := preCheck(); rpcErr != nil {
				return nil, rpcErr
			}
		}
		req, rpcErr := client.DecodePayload[Req](action, env.Payload, optional)
		if rpcErr != nil {
			d.guard.RecordAudit(action, "failed", "invalid_payload")
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, req)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return resp, nil
	})
}

func (d *Dispatcher) registerMachineHandlers(tc *client.TunnelClient) {
	d.registerMachineReadHandlers(tc)
	d.registerMachineWriteHandlers(tc)
}

func (d *Dispatcher) registerMachineReadHandlers(r client.ReadRegistrar) {
	client.RegisterEmptyRead(r, protocol.ActionGetMachineSkillsStatus, 0, func(_ context.Context) (*protocol.MachineSkillsStatusResponse, *protocol.RPCError) {
		sm := d.skillsManager()
		if sm == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "skills manager not configured"}
		}
		resp, err := sm.Status()
		if err != nil {
			return nil, toRPCError(err)
		}
		return resp, nil
	})

	client.RegisterEmptyRead(r, protocol.ActionGetMachineNetworkConfig, 0, func(_ context.Context) (protocol.NetworkAccelConfigView, *protocol.RPCError) {
		get := d.networkConfigGetter()
		if get == nil {
			return protocol.NetworkAccelConfigView{}, &protocol.RPCError{Code: protocol.ErrInternal, Message: "network config not configured"}
		}
		return get(), nil
	})

	client.RegisterEmptyRead(r, protocol.ActionGetMachineConfig, 0, func(_ context.Context) (protocol.GetMachineConfigResponse, *protocol.RPCError) {
		mgr := d.machineConfigManager()
		if mgr == nil {
			return protocol.GetMachineConfigResponse{}, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "machine config manager not configured"}
		}
		return mgr.GetMachineConfig(), nil
	})

	r.RegisterRead(protocol.ActionDiscoverCLIBinaries, 0, func(_ context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		mgr := d.machineConfigManager()
		if mgr == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "machine config manager not configured"}
		}
		req, rpcErr := client.DecodePayload[protocol.DiscoverCLIBinariesRequest](protocol.ActionDiscoverCLIBinaries, raw, true)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return mgr.DiscoverCLIBinaries(req)
	})

	r.RegisterRead(protocol.ActionGetMachineCLIStatus, 0, func(_ context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		ci := d.cliInstallManager()
		if ci == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "CLI status manager not configured"}
		}
		req, rpcErr := client.DecodePayload[protocol.GetMachineCLIStatusRequest](protocol.ActionGetMachineCLIStatus, raw, true)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return ci.GetStatus(context.Background(), req)
	})

	client.RegisterEmptyRead(r, protocol.ActionListMachineAPIKeys, 0, func(_ context.Context) (*protocol.ListMachineAPIKeysResponse, *protocol.RPCError) {
		ks, _ := d.apiKeyStore()
		if ks == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "official API key store not configured"}
		}
		items, err := ks.List()
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		return &protocol.ListMachineAPIKeysResponse{MachineID: d.cfg.MachineID, Keys: items}, nil
	})

	client.RegisterEmptyRead(r, protocol.ActionListClaudeProfiles, 0, func(_ context.Context) (*protocol.ListClaudeProfilesResponse, *protocol.RPCError) {
		ps, _ := d.claudeProfilesStore()
		if ps == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "claude provider profiles not configured"}
		}
		activeID, profiles, presets, err := ps.List()
		if err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
		return &protocol.ListClaudeProfilesResponse{
			MachineID:       d.cfg.MachineID,
			ActiveProfileID: activeID,
			Profiles:        profiles,
			Presets:         presets,
		}, nil
	})
}

func (d *Dispatcher) registerMachineWriteHandlers(r client.WriteRegistrar) {
	client.RegisterTypedWrite(r, protocol.ActionSetMachineMode, 0, func(ctx context.Context, _ protocol.SignedWriteEnvelope, p struct {
		Mode string `json:"mode"`
	}) (map[string]any, *protocol.RPCError) {
		modeIn := strings.TrimSpace(p.Mode)
		if modeIn == "" {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "mode is required"}
		}
		if err := d.guard.SetMode(modeIn); err != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: err.Error()}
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
		return map[string]any{"mode": mode}, nil
	})

	client.RegisterOptionalWrite(r, protocol.ActionSyncMachineSkills, 0, func(_ context.Context, _ protocol.SignedWriteEnvelope, req protocol.SyncMachineSkillsRequest) (*protocol.MachineSkillsStatusResponse, *protocol.RPCError) {
		sm := d.skillsManager()
		if sm == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "skills manager not configured"}
		}
		resp, err := sm.Sync(req.Agents)
		if err != nil {
			return nil, toRPCError(err)
		}
		return resp, nil
	})

	client.RegisterOptionalWrite(r, protocol.ActionUninstallMachineSkills, 0, func(_ context.Context, _ protocol.SignedWriteEnvelope, req protocol.UninstallMachineSkillsRequest) (*protocol.MachineSkillsStatusResponse, *protocol.RPCError) {
		sm := d.skillsManager()
		if sm == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "skills manager not configured"}
		}
		resp, err := sm.Uninstall(req.Agents)
		if err != nil {
			return nil, toRPCError(err)
		}
		return resp, nil
	})

	registerAuditedWrite(d, r, protocol.ActionSelfUpdate, selfUpdateTimeout, false,
		func() *protocol.RPCError {
			if d.selfUpdater() == nil {
				d.guard.RecordAudit(protocol.ActionSelfUpdate, "rejected", "updater_not_configured")
				return &protocol.RPCError{Code: protocol.ErrUpdateNotSupported, Message: "self-updater not configured"}
			}
			return nil
		},
		func(ctx context.Context, req protocol.SelfUpdateRequest) (*protocol.SelfUpdateResponse, *protocol.RPCError) {
			upd := d.selfUpdater()
			req.Channel = strings.TrimSpace(req.Channel)
			req.Version = strings.TrimSpace(req.Version)
			req.Commit = strings.TrimSpace(req.Commit)
			req.AssetURL = strings.TrimSpace(req.AssetURL)
			req.SHA256 = strings.TrimSpace(req.SHA256)
			if req.Channel == "" || req.Version == "" || req.AssetURL == "" || req.SHA256 == "" {
				d.guard.RecordAudit(protocol.ActionSelfUpdate, "failed", "missing_required_fields")
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "channel, version, asset_url, and sha256 are required"}
			}
			if req.Channel != "release" && req.Channel != "dev" {
				d.guard.RecordAudit(protocol.ActionSelfUpdate, "failed", "invalid_channel="+req.Channel)
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "channel must be release or dev"}
			}
			res, err := upd.Apply(ctx, updater.ApplyParams{
				Channel: req.Channel, Version: req.Version, Commit: req.Commit, AssetURL: req.AssetURL, SHA256: req.SHA256,
			})
			if err != nil {
				switch {
				case errors.Is(err, updater.ErrInProgress):
					d.guard.RecordAudit(protocol.ActionSelfUpdate, "rejected", fmt.Sprintf("in_progress version=%s", req.Version))
					return nil, &protocol.RPCError{Code: protocol.ErrUpdateInProgress, Message: err.Error()}
				case errors.Is(err, updater.ErrNotSupported):
					d.guard.RecordAudit(protocol.ActionSelfUpdate, "rejected", fmt.Sprintf("not_supported version=%s", req.Version))
					return nil, &protocol.RPCError{Code: protocol.ErrUpdateNotSupported, Message: err.Error()}
				default:
					d.guard.RecordAudit(protocol.ActionSelfUpdate, "failed", fmt.Sprintf("version=%s err=%s", req.Version, err.Error()))
					return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
				}
			}
			d.guard.RecordAudit(protocol.ActionSelfUpdate, "ok", fmt.Sprintf("previous=%s target=%s commit=%s sha256=%s", res.PreviousVersion, res.TargetVersion, req.Commit, req.SHA256))
			return &protocol.SelfUpdateResponse{Status: res.Status, PreviousVersion: res.PreviousVersion, TargetVersion: res.TargetVersion}, nil
		},
	)

	registerAuditedWrite(d, r, protocol.ActionSetMachineNetworkConfig, 0, false,
		func() *protocol.RPCError {
			if d.networkConfigSetter() == nil {
				d.guard.RecordAudit(protocol.ActionSetMachineNetworkConfig, "rejected", "network_config_not_configured")
				return &protocol.RPCError{Code: protocol.ErrInternal, Message: "network config not configured"}
			}
			return nil
		},
		func(_ context.Context, req protocol.SetMachineNetworkConfigPayload) (protocol.NetworkAccelConfigView, *protocol.RPCError) {
			view, rpcErr := d.networkConfigSetter()(req)
			if rpcErr != nil {
				maskedProxy, _ := updater.RedactProxyURL(req.ProxyURL)
				safeErr := sysconfig.RedactSecretFromText(rpcErr.Message, req.ProxyURL)
				d.guard.RecordAudit(protocol.ActionSetMachineNetworkConfig, "failed",
					sysconfig.FormatNetworkAuditDetail(req.Mode, maskedProxy, req.MirrorURL, req.ApplyToRuntimes, safeErr))
				return protocol.NetworkAccelConfigView{}, &protocol.RPCError{Code: rpcErr.Code, Message: safeErr}
			}
			maskedProxy, _ := updater.RedactProxyURL(view.ProxyURL)
			d.guard.RecordAudit(protocol.ActionSetMachineNetworkConfig, "ok",
				sysconfig.FormatNetworkAuditDetail(view.Mode, maskedProxy, view.MirrorURL, view.ApplyToRuntimes, ""))
			if ci := d.cliInstallManager(); ci != nil {
				ci.InvalidateCache()
			}
			return view, nil
		},
	)

	registerAuditedWrite(d, r, protocol.ActionUpdateMachineConfig, 0, false,
		func() *protocol.RPCError {
			if d.machineConfigManager() == nil {
				d.guard.RecordAudit(protocol.ActionUpdateMachineConfig, "rejected", "machine_config_not_configured")
				return &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "machine config manager not configured"}
			}
			return nil
		},
		func(ctx context.Context, req protocol.UpdateMachineConfigPayload) (*protocol.UpdateMachineConfigResponse, *protocol.RPCError) {
			resp, rpcErr := d.machineConfigManager().UpdateMachineConfig(ctx, req)
			if rpcErr != nil {
				d.guard.RecordAudit(protocol.ActionUpdateMachineConfig, "failed", fmt.Sprintf("code=%s", rpcErr.Code))
				return nil, rpcErr
			}
			d.SetMachineName(resp.Config.MachineName)
			if ci := d.cliInstallManager(); ci != nil {
				ci.InvalidateCache()
			}
			d.guard.RecordAudit(protocol.ActionUpdateMachineConfig, "ok", fmt.Sprintf(
				"machine_name_changed=%t roots_count=%d enabled_clis=%s broad_root_confirmed=%t",
				req.MachineName != nil, len(resp.Config.AllowedRoots), strings.Join(resp.Config.EnabledCLIs, ","), req.ConfirmBroadRoot,
			))
			_ = d.EmitEvent(ctx, "machine.status", map[string]any{
				"machine_id": d.cfg.MachineID, "online": true, "mode": d.guard.Mode(), "name": resp.Config.MachineName,
			})
			_ = d.EmitEvent(ctx, protocol.EventMachineConfigUpdated, protocol.MachineConfigUpdatedEvent{
				MachineID: resp.Config.MachineID, MachineName: resp.Config.MachineName,
				AllowedRoots: resp.Config.AllowedRoots, EnabledCLIs: resp.Config.EnabledCLIs,
				UnrestrictedRootWarning: resp.Config.UnrestrictedRootWarning,
			})
			return resp, nil
		},
	)

	registerAuditedWrite(d, r, protocol.ActionCreateProjectDir, 0, false, nil,
		func(ctx context.Context, req protocol.CreateProjectDirPayload) (*protocol.CreateProjectDirResponse, *protocol.RPCError) {
			resp, rpcErr := sysconfig.CreateProjectDir(ctx, d.guard, req)
			if rpcErr != nil {
				d.guard.RecordAudit(protocol.ActionCreateProjectDir, "failed", fmt.Sprintf("code=%s init_git=%t", rpcErr.Code, req.InitGit))
				return nil, rpcErr
			}
			d.guard.RecordAudit(protocol.ActionCreateProjectDir, "ok", fmt.Sprintf("created=%s init_git=%t is_git_repo=%t", resp.Name, req.InitGit, resp.IsGitRepo))
			return resp, nil
		},
	)

	requireCLIInstaller := func(action string) func() *protocol.RPCError {
		return func() *protocol.RPCError {
			if d.cliInstallManager() == nil {
				d.guard.RecordAudit(action, "rejected", "cli_installer_not_configured")
				return &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "CLI install manager not configured"}
			}
			return nil
		}
	}
	registerAuditedWrite(d, r, protocol.ActionInstallMachineCLI, 0, false, requireCLIInstaller(protocol.ActionInstallMachineCLI),
		func(_ context.Context, req protocol.InstallMachineCLIPayload) (*protocol.InstallMachineCLIResponse, *protocol.RPCError) {
			resp, rpcErr := d.cliInstallManager().StartInstall(req)
			if rpcErr != nil {
				d.guard.RecordAudit(protocol.ActionInstallMachineCLI, "rejected", fmt.Sprintf("cli=%s action=%s code=%s", strings.TrimSpace(req.CLI), strings.TrimSpace(req.Action), rpcErr.Code))
				return nil, rpcErr
			}
			return resp, nil
		},
	)
	registerAuditedWrite(d, r, protocol.ActionCancelMachineCLIInstall, 0, true, requireCLIInstaller(protocol.ActionCancelMachineCLIInstall),
		func(_ context.Context, req protocol.CancelMachineCLIInstallPayload) (*protocol.CancelMachineCLIInstallResponse, *protocol.RPCError) {
			resp, rpcErr := d.cliInstallManager().CancelInstall(req)
			if rpcErr != nil {
				d.guard.RecordAudit(protocol.ActionCancelMachineCLIInstall, "failed", fmt.Sprintf("code=%s", rpcErr.Code))
				return nil, rpcErr
			}
			return resp, nil
		},
	)

	registerAuditedWrite(d, r, protocol.ActionRestartMachineAgent, 0, true,
		func() *protocol.RPCError {
			restarter, ok := d.selfUpdater().(ServiceRestarter)
			if !ok || restarter == nil {
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "restarter_not_configured")
				return &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "managed service restart is not configured"}
			}
			return nil
		},
		func(ctx context.Context, req protocol.RestartMachineAgentPayload) (*protocol.RestartMachineAgentResponse, *protocol.RPCError) {
			restarter := d.selfUpdater().(ServiceRestarter)
			reason, reasonErr := validateRestartReason(req.Reason)
			if reasonErr != nil {
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "failed", "invalid_reason")
				return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: reasonErr.Error()}
			}
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "readonly_mode")
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			cfgPath, cfgBackupPath := "", ""
			if mgr := d.machineConfigManager(); mgr != nil {
				cfgPath = mgr.ConfigPath()
				if cfgPath != "" {
					cfgBackupPath = cfgPath + ".bak"
				}
			}
			activeSessions := d.currentActiveSessionCount()
			res, err := restarter.ScheduleServiceRestart(ctx, updater.ServiceRestartParams{
				Delay: updater.DefaultRestartDelay, ConfigPath: cfgPath, ConfigBackupPath: cfgBackupPath, Reason: reason,
			})
			if err != nil {
				switch {
				case errors.Is(err, updater.ErrInProgress):
					d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "update_in_progress")
					return nil, &protocol.RPCError{Code: protocol.ErrUpdateInProgress, Message: err.Error()}
				case errors.Is(err, updater.ErrRestartCooldown):
					d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "restart_cooldown")
					return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: err.Error()}
				case errors.Is(err, updater.ErrNotSupported):
					d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "not_supported")
					return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: err.Error()}
				default:
					d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "failed", err.Error())
					return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
				}
			}
			d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "ok",
				fmt.Sprintf("strategy=%s delay_sec=%d active_sessions=%d reason=%q", res.Strategy, res.DelaySec, activeSessions, reason))
			return &protocol.RestartMachineAgentResponse{Status: res.Status, Strategy: res.Strategy, DelaySec: res.DelaySec}, nil
		},
	)

	requireAPIKeys := func(action string) func() *protocol.RPCError {
		return func() *protocol.RPCError {
			ks, _ := d.apiKeyStore()
			if ks == nil {
				d.guard.RecordAudit(action, "rejected", "api_key_store_not_configured")
				return &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "official API key store not configured"}
			}
			return nil
		}
	}
	registerAuditedWrite(d, r, protocol.ActionSetMachineAPIKey, 0, false, requireAPIKeys(protocol.ActionSetMachineAPIKey),
		func(ctx context.Context, req protocol.SetMachineAPIKeyPayload) (*protocol.SetMachineAPIKeyResponse, *protocol.RPCError) {
			ks, recycleIdle := d.apiKeyStore()
			safeKey := sanitizeAPIKeyAuditField(req.EnvKey)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "rejected", fmt.Sprintf("readonly_mode env_key=%s", safeKey))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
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
				return nil, &protocol.RPCError{Code: code, Message: safeMsg}
			}
			if recycleIdle != nil {
				for _, cli := range item.Consumers {
					_, _ = recycleIdle(ctx, cli)
				}
			}
			d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "ok", fmt.Sprintf("env_key=%s masked=%s", item.EnvKey, item.MaskedHint))
			return &protocol.SetMachineAPIKeyResponse{OK: true, Item: item}, nil
		},
	)
	registerAuditedWrite(d, r, protocol.ActionDeleteMachineAPIKey, 0, false, requireAPIKeys(protocol.ActionDeleteMachineAPIKey),
		func(ctx context.Context, req protocol.DeleteMachineAPIKeyPayload) (*protocol.DeleteMachineAPIKeyResponse, *protocol.RPCError) {
			ks, recycleIdle := d.apiKeyStore()
			safeKey := sanitizeAPIKeyAuditField(req.EnvKey)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "rejected", fmt.Sprintf("readonly_mode env_key=%s", safeKey))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			item, err := ks.Delete(req.EnvKey)
			if err != nil {
				code := protocol.ErrInternal
				if errors.Is(err, secrets.ErrInvalidInput) {
					code = protocol.ErrBadRequest
				}
				d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "failed", fmt.Sprintf("action=delete env_key=%s code=%s", safeKey, code))
				return nil, &protocol.RPCError{Code: code, Message: err.Error()}
			}
			if recycleIdle != nil {
				for _, cli := range item.Consumers {
					_, _ = recycleIdle(ctx, cli)
				}
			}
			d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "ok", fmt.Sprintf("action=delete env_key=%s source=%s", item.EnvKey, item.Source))
			return &protocol.DeleteMachineAPIKeyResponse{OK: true, Item: item}, nil
		},
	)

	requireClaudeProfiles := func(action string) func() *protocol.RPCError {
		return func() *protocol.RPCError {
			ps, _ := d.claudeProfilesStore()
			if ps == nil {
				d.guard.RecordAudit(action, "rejected", "claude_profiles_not_configured")
				return &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "claude provider profiles not configured"}
			}
			return nil
		}
	}
	mapSecretErrCode := func(err error) protocol.ErrorCode {
		switch {
		case errors.Is(err, secrets.ErrInvalidInput):
			return protocol.ErrBadRequest
		case errors.Is(err, secrets.ErrConflict):
			return protocol.ErrConflict
		case errors.Is(err, secrets.ErrNotFound):
			return protocol.ErrNotFound
		default:
			return protocol.ErrInternal
		}
	}
	registerAuditedWrite(d, r, protocol.ActionUpsertClaudeProfile, 0, false, requireClaudeProfiles(protocol.ActionUpsertClaudeProfile),
		func(ctx context.Context, req protocol.UpsertClaudeProfilePayload) (*protocol.UpsertClaudeProfileResponse, *protocol.RPCError) {
			ps, recycleIdle := d.claudeProfilesStore()
			safeID := sanitizeAPIKeyAuditField(req.ID)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			activeID, view, profiles, err := ps.Upsert(req)
			if err != nil {
				code := mapSecretErrCode(err)
				safeMsg := sysconfig.RedactSecretFromText(err.Error(), req.AuthToken)
				if trimmed := strings.TrimSpace(req.AuthToken); trimmed != "" && trimmed != req.AuthToken {
					safeMsg = sysconfig.RedactSecretFromText(safeMsg, trimmed)
				}
				d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
				return nil, &protocol.RPCError{Code: code, Message: safeMsg}
			}
			if recycleIdle != nil {
				_, _ = recycleIdle(ctx, "claude")
			}
			d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "ok",
				fmt.Sprintf("id=%s base_url=%s auth_mode=%s token_masked=%s activate=%t", view.ID, view.BaseURL, view.AuthMode, view.TokenMasked, req.Activate))
			return &protocol.UpsertClaudeProfileResponse{OK: true, ActiveProfileID: activeID, Profile: view, Profiles: profiles}, nil
		},
	)
	registerAuditedWrite(d, r, protocol.ActionDeleteClaudeProfile, 0, false, requireClaudeProfiles(protocol.ActionDeleteClaudeProfile),
		func(ctx context.Context, req protocol.DeleteClaudeProfilePayload) (*protocol.DeleteClaudeProfileResponse, *protocol.RPCError) {
			ps, recycleIdle := d.claudeProfilesStore()
			safeID := sanitizeAPIKeyAuditField(req.ID)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			activeID, profiles, err := ps.Delete(req.ID)
			if err != nil {
				code := mapSecretErrCode(err)
				d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
				return nil, &protocol.RPCError{Code: code, Message: err.Error()}
			}
			if recycleIdle != nil {
				_, _ = recycleIdle(ctx, "claude")
			}
			d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "ok", fmt.Sprintf("id=%s active=%s", safeID, activeID))
			return &protocol.DeleteClaudeProfileResponse{OK: true, ActiveProfileID: activeID, Profiles: profiles}, nil
		},
	)
	registerAuditedWrite(d, r, protocol.ActionActivateClaudeProfile, 0, false, requireClaudeProfiles(protocol.ActionActivateClaudeProfile),
		func(ctx context.Context, req protocol.ActivateClaudeProfilePayload) (*protocol.ActivateClaudeProfileResponse, *protocol.RPCError) {
			ps, recycleIdle := d.claudeProfilesStore()
			safeID := sanitizeAPIKeyAuditField(req.ID)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			activeID, profiles, err := ps.Activate(req.ID)
			if err != nil {
				code := mapSecretErrCode(err)
				d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
				return nil, &protocol.RPCError{Code: code, Message: err.Error()}
			}
			if recycleIdle != nil {
				_, _ = recycleIdle(ctx, "claude")
			}
			d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "ok", fmt.Sprintf("id=%s", activeID))
			return &protocol.ActivateClaudeProfileResponse{OK: true, ActiveProfileID: activeID, Profiles: profiles}, nil
		},
	)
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
