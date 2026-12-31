package rpcwiring

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/cliadmin"
	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/secrets"
	"github.com/66Ronghua99/Hydra/internal/agent/skillsmgr"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/discovery"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
)

type apiKeyHandle struct {
	store   APIKeyStore
	recycle func(ctx context.Context, agentType string) (bool, int)
}

type claudeProfilesHandle struct {
	store   ClaudeProfilesService
	recycle func(ctx context.Context, agentType string) (bool, int)
}

func registerAuditedServiceWrite[Svc, Req, Resp any](
	d *Dispatcher,
	r client.WriteRegistrar,
	action string,
	timeout time.Duration,
	optional bool,
	resolve func() (Svc, *protocol.RPCError),
	fn func(ctx context.Context, svc Svc, req Req) (Resp, *protocol.RPCError),
) {
	r.RegisterSignedWrite(action, timeout, func(ctx context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		var svc Svc
		if resolve != nil {
			var rpcErr *protocol.RPCError
			svc, rpcErr = resolve()
			if rpcErr != nil {
				return nil, rpcErr
			}
		}
		req, rpcErr := client.DecodePayload[Req](action, env.Payload, optional)
		if rpcErr != nil {
			d.guard.RecordAudit(action, "failed", "invalid_payload")
			return nil, rpcErr
		}
		resp, rpcErr := fn(ctx, svc, req)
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

	r.RegisterRead(protocol.ActionDiscoverPeers, peerDiscoverTimeout, func(ctx context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		req, rpcErr := client.DecodePayload[protocol.DiscoverPeersRPCRequest](protocol.ActionDiscoverPeers, raw, true)
		if rpcErr != nil {
			return nil, rpcErr
		}
		d.mu.RLock()
		discoverFn := d.peerDiscovery
		d.mu.RUnlock()
		if discoverFn != nil {
			resp := discoverFn(ctx, req.Refresh)
			if resp.Peers == nil {
				resp.Peers = []protocol.DiscoveredPeerRPCEntry{}
			}
			return resp, nil
		}
		// Never touch host network/Tailscale inside automated sandboxes without an injected provider.
		if strings.TrimSpace(os.Getenv("HYDRA_NO_SERVICE_CTL")) == "1" {
			return protocol.DiscoverPeersRPCResponse{
				Peers:              []protocol.DiscoveredPeerRPCEntry{},
				TailscaleAvailable: false,
				LANAvailable:       false,
				ScannedAt:          time.Now().Unix(),
			}, nil
		}
		selfID := ""
		if d.cfg != nil {
			selfID = strings.TrimSpace(d.cfg.MachineID)
		}
		d.mu.Lock()
		if d.defaultPeerDiscoveryEng == nil {
			d.defaultPeerDiscoveryEng = discovery.NewEngine()
		}
		eng := d.defaultPeerDiscoveryEng
		d.mu.Unlock()
		return DiscoverPeersForRPC(ctx, eng, selfID, req.Refresh), nil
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

func registerSkillsWrite[Req any](
	d *Dispatcher,
	r client.WriteRegistrar,
	action string,
	fn func(sm *skillsmgr.Manager, req Req) (*protocol.MachineSkillsStatusResponse, error),
) {
	r.RegisterSignedWrite(action, 0, func(_ context.Context, env protocol.SignedWriteEnvelope) (any, *protocol.RPCError) {
		sm := d.skillsManager()
		if sm == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "skills manager not configured"}
		}
		req, rpcErr := client.DecodePayload[Req](action, env.Payload, true)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resp, err := fn(sm, req)
		if err != nil {
			return nil, toRPCError(err)
		}
		return resp, nil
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

	registerSkillsWrite(d, r, protocol.ActionSyncMachineSkills, func(sm *skillsmgr.Manager, req protocol.SyncMachineSkillsRequest) (*protocol.MachineSkillsStatusResponse, error) {
		return sm.Sync(req.Agents)
	})
	registerSkillsWrite(d, r, protocol.ActionUninstallMachineSkills, func(sm *skillsmgr.Manager, req protocol.UninstallMachineSkillsRequest) (*protocol.MachineSkillsStatusResponse, error) {
		return sm.Uninstall(req.Agents)
	})

	registerAuditedServiceWrite(d, r, protocol.ActionSelfUpdate, selfUpdateTimeout, false,
		func() (SelfUpdater, *protocol.RPCError) {
			upd := d.selfUpdater()
			if upd == nil {
				d.guard.RecordAudit(protocol.ActionSelfUpdate, "rejected", "updater_not_configured")
				return nil, &protocol.RPCError{Code: protocol.ErrUpdateNotSupported, Message: "self-updater not configured"}
			}
			return upd, nil
		},
		func(ctx context.Context, upd SelfUpdater, req protocol.SelfUpdateRequest) (*protocol.SelfUpdateResponse, *protocol.RPCError) {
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

	registerAuditedServiceWrite(d, r, protocol.ActionSetMachineNetworkConfig, 0, false,
		func() (sysconfig.NetworkConfigSetter, *protocol.RPCError) {
			set := d.networkConfigSetter()
			if set == nil {
				d.guard.RecordAudit(protocol.ActionSetMachineNetworkConfig, "rejected", "network_config_not_configured")
				return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: "network config not configured"}
			}
			return set, nil
		},
		func(_ context.Context, set sysconfig.NetworkConfigSetter, req protocol.SetMachineNetworkConfigPayload) (protocol.NetworkAccelConfigView, *protocol.RPCError) {
			view, rpcErr := set(req)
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

	registerAuditedServiceWrite(d, r, protocol.ActionUpdateMachineConfig, 0, false,
		func() (*sysconfig.MachineConfigManager, *protocol.RPCError) {
			mgr := d.machineConfigManager()
			if mgr == nil {
				d.guard.RecordAudit(protocol.ActionUpdateMachineConfig, "rejected", "machine_config_not_configured")
				return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "machine config manager not configured"}
			}
			return mgr, nil
		},
		func(ctx context.Context, mgr *sysconfig.MachineConfigManager, req protocol.UpdateMachineConfigPayload) (*protocol.UpdateMachineConfigResponse, *protocol.RPCError) {
			resp, rpcErr := mgr.UpdateMachineConfig(ctx, req)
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

	registerAuditedServiceWrite(d, r, protocol.ActionCreateProjectDir, 0, false, nil,
		func(ctx context.Context, _ struct{}, req protocol.CreateProjectDirPayload) (*protocol.CreateProjectDirResponse, *protocol.RPCError) {
			resp, rpcErr := sysconfig.CreateProjectDir(ctx, d.guard, req)
			if rpcErr != nil {
				d.guard.RecordAudit(protocol.ActionCreateProjectDir, "failed", fmt.Sprintf("code=%s init_git=%t", rpcErr.Code, req.InitGit))
				return nil, rpcErr
			}
			d.guard.RecordAudit(protocol.ActionCreateProjectDir, "ok", fmt.Sprintf("created=%s init_git=%t is_git_repo=%t", resp.Name, req.InitGit, resp.IsGitRepo))
			return resp, nil
		},
	)

	resolveCLIInstaller := func(action string) func() (*cliadmin.CLIInstallManager, *protocol.RPCError) {
		return func() (*cliadmin.CLIInstallManager, *protocol.RPCError) {
			ci := d.cliInstallManager()
			if ci == nil {
				d.guard.RecordAudit(action, "rejected", "cli_installer_not_configured")
				return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "CLI install manager not configured"}
			}
			return ci, nil
		}
	}
	registerAuditedServiceWrite(d, r, protocol.ActionInstallMachineCLI, 0, false, resolveCLIInstaller(protocol.ActionInstallMachineCLI),
		func(_ context.Context, ci *cliadmin.CLIInstallManager, req protocol.InstallMachineCLIPayload) (*protocol.InstallMachineCLIResponse, *protocol.RPCError) {
			resp, rpcErr := ci.StartInstall(req)
			if rpcErr != nil {
				d.guard.RecordAudit(protocol.ActionInstallMachineCLI, "rejected", fmt.Sprintf("cli=%s action=%s code=%s", strings.TrimSpace(req.CLI), strings.TrimSpace(req.Action), rpcErr.Code))
				return nil, rpcErr
			}
			return resp, nil
		},
	)
	registerAuditedServiceWrite(d, r, protocol.ActionCancelMachineCLIInstall, 0, true, resolveCLIInstaller(protocol.ActionCancelMachineCLIInstall),
		func(_ context.Context, ci *cliadmin.CLIInstallManager, req protocol.CancelMachineCLIInstallPayload) (*protocol.CancelMachineCLIInstallResponse, *protocol.RPCError) {
			resp, rpcErr := ci.CancelInstall(req)
			if rpcErr != nil {
				d.guard.RecordAudit(protocol.ActionCancelMachineCLIInstall, "failed", fmt.Sprintf("code=%s", rpcErr.Code))
				return nil, rpcErr
			}
			return resp, nil
		},
	)

	registerAuditedServiceWrite(d, r, protocol.ActionRestartMachineAgent, 0, true,
		func() (ServiceRestarter, *protocol.RPCError) {
			restarter, ok := d.selfUpdater().(ServiceRestarter)
			if !ok || restarter == nil {
				d.guard.RecordAudit(protocol.ActionRestartMachineAgent, "rejected", "restarter_not_configured")
				return nil, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "managed service restart is not configured"}
			}
			return restarter, nil
		},
		func(ctx context.Context, restarter ServiceRestarter, req protocol.RestartMachineAgentPayload) (*protocol.RestartMachineAgentResponse, *protocol.RPCError) {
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

	resolveAPIKeys := func(action string) func() (apiKeyHandle, *protocol.RPCError) {
		return func() (apiKeyHandle, *protocol.RPCError) {
			ks, recycle := d.apiKeyStore()
			if ks == nil {
				d.guard.RecordAudit(action, "rejected", "api_key_store_not_configured")
				return apiKeyHandle{}, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "official API key store not configured"}
			}
			return apiKeyHandle{store: ks, recycle: recycle}, nil
		}
	}
	registerAuditedServiceWrite(d, r, protocol.ActionSetMachineAPIKey, 0, false, resolveAPIKeys(protocol.ActionSetMachineAPIKey),
		func(ctx context.Context, h apiKeyHandle, req protocol.SetMachineAPIKeyPayload) (*protocol.SetMachineAPIKeyResponse, *protocol.RPCError) {
			safeKey := sanitizeAPIKeyAuditField(req.EnvKey)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "rejected", fmt.Sprintf("readonly_mode env_key=%s", safeKey))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			item, err := h.store.Set(req.EnvKey, req.Value)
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
			if h.recycle != nil {
				for _, cli := range item.Consumers {
					_, _ = h.recycle(ctx, cli)
				}
			}
			d.guard.RecordAudit(protocol.ActionSetMachineAPIKey, "ok", fmt.Sprintf("env_key=%s masked=%s", item.EnvKey, item.MaskedHint))
			return &protocol.SetMachineAPIKeyResponse{OK: true, Item: item}, nil
		},
	)
	registerAuditedServiceWrite(d, r, protocol.ActionDeleteMachineAPIKey, 0, false, resolveAPIKeys(protocol.ActionDeleteMachineAPIKey),
		func(ctx context.Context, h apiKeyHandle, req protocol.DeleteMachineAPIKeyPayload) (*protocol.DeleteMachineAPIKeyResponse, *protocol.RPCError) {
			safeKey := sanitizeAPIKeyAuditField(req.EnvKey)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "rejected", fmt.Sprintf("readonly_mode env_key=%s", safeKey))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			item, err := h.store.Delete(req.EnvKey)
			if err != nil {
				code := protocol.ErrInternal
				if errors.Is(err, secrets.ErrInvalidInput) {
					code = protocol.ErrBadRequest
				}
				d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "failed", fmt.Sprintf("action=delete env_key=%s code=%s", safeKey, code))
				return nil, &protocol.RPCError{Code: code, Message: err.Error()}
			}
			if h.recycle != nil {
				for _, cli := range item.Consumers {
					_, _ = h.recycle(ctx, cli)
				}
			}
			d.guard.RecordAudit(protocol.ActionDeleteMachineAPIKey, "ok", fmt.Sprintf("action=delete env_key=%s source=%s", item.EnvKey, item.Source))
			return &protocol.DeleteMachineAPIKeyResponse{OK: true, Item: item}, nil
		},
	)

	resolveClaudeProfiles := func(action string) func() (claudeProfilesHandle, *protocol.RPCError) {
		return func() (claudeProfilesHandle, *protocol.RPCError) {
			ps, recycle := d.claudeProfilesStore()
			if ps == nil {
				d.guard.RecordAudit(action, "rejected", "claude_profiles_not_configured")
				return claudeProfilesHandle{}, &protocol.RPCError{Code: protocol.ErrNotSupported, Message: "claude provider profiles not configured"}
			}
			return claudeProfilesHandle{store: ps, recycle: recycle}, nil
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
	registerAuditedServiceWrite(d, r, protocol.ActionUpsertClaudeProfile, 0, false, resolveClaudeProfiles(protocol.ActionUpsertClaudeProfile),
		func(ctx context.Context, h claudeProfilesHandle, req protocol.UpsertClaudeProfilePayload) (*protocol.UpsertClaudeProfileResponse, *protocol.RPCError) {
			safeID := sanitizeAPIKeyAuditField(req.ID)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			activeID, view, profiles, err := h.store.Upsert(req)
			if err != nil {
				code := mapSecretErrCode(err)
				safeMsg := sysconfig.RedactSecretFromText(err.Error(), req.AuthToken)
				if trimmed := strings.TrimSpace(req.AuthToken); trimmed != "" && trimmed != req.AuthToken {
					safeMsg = sysconfig.RedactSecretFromText(safeMsg, trimmed)
				}
				d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
				return nil, &protocol.RPCError{Code: code, Message: safeMsg}
			}
			if h.recycle != nil {
				_, _ = h.recycle(ctx, "claude")
			}
			d.guard.RecordAudit(protocol.ActionUpsertClaudeProfile, "ok",
				fmt.Sprintf("id=%s base_url=%s auth_mode=%s token_masked=%s activate=%t", view.ID, view.BaseURL, view.AuthMode, view.TokenMasked, req.Activate))
			return &protocol.UpsertClaudeProfileResponse{OK: true, ActiveProfileID: activeID, Profile: view, Profiles: profiles}, nil
		},
	)
	registerAuditedServiceWrite(d, r, protocol.ActionDeleteClaudeProfile, 0, false, resolveClaudeProfiles(protocol.ActionDeleteClaudeProfile),
		func(ctx context.Context, h claudeProfilesHandle, req protocol.DeleteClaudeProfilePayload) (*protocol.DeleteClaudeProfileResponse, *protocol.RPCError) {
			safeID := sanitizeAPIKeyAuditField(req.ID)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			activeID, profiles, err := h.store.Delete(req.ID)
			if err != nil {
				code := mapSecretErrCode(err)
				d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
				return nil, &protocol.RPCError{Code: code, Message: err.Error()}
			}
			if h.recycle != nil {
				_, _ = h.recycle(ctx, "claude")
			}
			d.guard.RecordAudit(protocol.ActionDeleteClaudeProfile, "ok", fmt.Sprintf("id=%s active=%s", safeID, activeID))
			return &protocol.DeleteClaudeProfileResponse{OK: true, ActiveProfileID: activeID, Profiles: profiles}, nil
		},
	)
	registerAuditedServiceWrite(d, r, protocol.ActionActivateClaudeProfile, 0, false, resolveClaudeProfiles(protocol.ActionActivateClaudeProfile),
		func(ctx context.Context, h claudeProfilesHandle, req protocol.ActivateClaudeProfilePayload) (*protocol.ActivateClaudeProfileResponse, *protocol.RPCError) {
			safeID := sanitizeAPIKeyAuditField(req.ID)
			if d.guard.Mode() == config.ModeReadOnly {
				d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "rejected", fmt.Sprintf("readonly_mode id=%s", safeID))
				return nil, &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only kill-switch mode"}
			}
			activeID, profiles, err := h.store.Activate(req.ID)
			if err != nil {
				code := mapSecretErrCode(err)
				d.guard.RecordAudit(protocol.ActionActivateClaudeProfile, "failed", fmt.Sprintf("id=%s code=%s", safeID, code))
				return nil, &protocol.RPCError{Code: code, Message: err.Error()}
			}
			if h.recycle != nil {
				_, _ = h.recycle(ctx, "claude")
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

// DiscoverPeersForRPC runs the bounded Tailscale/LAN discovery engine and maps
// results to the strictly read-only, non-secret DiscoverPeersRPCResponse,
// excluding the querying host itself.
func DiscoverPeersForRPC(
	ctx context.Context,
	eng *discovery.Engine,
	selfMachineID string,
	refresh bool,
) protocol.DiscoverPeersRPCResponse {
	if eng == nil {
		return protocol.DiscoverPeersRPCResponse{
			Peers:     []protocol.DiscoveredPeerRPCEntry{},
			ScannedAt: time.Now().Unix(),
		}
	}
	res := eng.Discover(ctx, discovery.DiscoverOptions{
		Refresh:       refresh,
		SelfMachineID: strings.TrimSpace(selfMachineID),
	})
	entries := make([]protocol.DiscoveredPeerRPCEntry, 0, len(res.Peers))
	for _, p := range res.Peers {
		if p.IsSelf || strings.TrimSpace(p.MachineID) == "" || len(p.Addresses) == 0 {
			continue
		}
		addrs := append([]string(nil), p.Addresses...)
		sources := append([]string(nil), p.Sources...)
		entries = append(entries, protocol.DiscoveredPeerRPCEntry{
			MachineID:     p.MachineID,
			Name:          p.Name,
			OS:            p.OS,
			Arch:          p.Arch,
			Version:       p.Version,
			MachinePubKey: p.MachinePubKey,
			Addresses:     addrs,
			Sources:       sources,
			Pairable:      p.Pairable,
		})
	}
	return protocol.DiscoverPeersRPCResponse{
		Peers:              entries,
		TailscaleAvailable: res.TailscaleAvailable,
		LANAvailable:       res.LANAvailable,
		ScannedAt:          res.ScannedAt,
	}
}
