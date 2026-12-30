package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	_ "time/tzdata"

	"github.com/66Ronghua99/Hydra/internal/agent/accounts"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters/agy"
	claudeadapter "github.com/66Ronghua99/Hydra/internal/agent/adapters/claude"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters/codex"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters/kimi"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters/omp"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters/opencode"
	"github.com/66Ronghua99/Hydra/internal/agent/adapters/qwencode"
	"github.com/66Ronghua99/Hydra/internal/agent/checkpoint"
	"github.com/66Ronghua99/Hydra/internal/agent/cliadmin"
	"github.com/66Ronghua99/Hydra/internal/agent/client"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/coworker"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/agent/hubdial"
	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/agent/rpcwiring"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/agent/secrets"
	"github.com/66Ronghua99/Hydra/internal/agent/skillsmgr"
	"github.com/66Ronghua99/Hydra/internal/agent/store"
	"github.com/66Ronghua99/Hydra/internal/agent/sysconfig"
	"github.com/66Ronghua99/Hydra/internal/agent/taskhub"
	"github.com/66Ronghua99/Hydra/internal/agent/tmux"
	"github.com/66Ronghua99/Hydra/internal/agent/watcher"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/66Ronghua99/Hydra/internal/updater"
	"github.com/66Ronghua99/Hydra/internal/version"
)

func main() {
	if err := fssec.HardenDLLSearchPath(); err != nil {
		log.Printf("warning: harden DLL search path: %v", err)
	}
	if len(os.Args) < 2 {
		log.Fatalf("usage: agent-server <enroll|serve|mode|bot-trust|skills|cli-admin|runtime-broker|runtime|version> [flags]")
	}
	switch os.Args[1] {
	case "enroll":
		runEnroll(os.Args[2:])
	case "serve":
		runServe(os.Args[2:])
	case "mode":
		runMode(os.Args[2:])
	case "bot-trust":
		runBotTrust(os.Args[2:])
	case "skills":
		runSkills(os.Args[2:])
	case "cli-admin":
		runCLIAdmin(os.Args[2:])
	case "runtime-broker":
		runRuntimeBroker(os.Args[2:])
	case "runtime":
		runRuntime(os.Args[2:])
	case "version", "--version", "-version":
		fmt.Println(version.Current().String())
	default:
		log.Fatalf("unknown subcommand %q (expected enroll, serve, mode, bot-trust, skills, cli-admin, runtime-broker, runtime, or version)", os.Args[1])
	}
}

func runSkills(args []string) {
	if len(args) < 1 {
		log.Fatalf("usage: agent-server skills <status|sync|uninstall> [--dir <config-dir>] [--agents agy,codex,omp,kimi-code]")
	}
	sub := args[0]
	fs := flag.NewFlagSet("skills "+sub, flag.ExitOnError)
	dir := fs.String("dir", config.DefaultConfigDir(), "Hydra agent data directory")
	agentsFlag := fs.String("agents", "", "Comma-separated target agents (agy,codex,omp,kimi-code)")
	_ = fs.Parse(args[1:])

	cfgPath := filepath.Join(*dir, "config.yaml")
	cfg, cfgErr := config.Load(cfgPath)
	if cfgErr != nil {
		fmt.Fprintf(os.Stderr, "warning: could not load %s (%v); defaulting to all known agents when --agents is omitted\n", cfgPath, cfgErr)
	}
	sm := skillsmgr.NewManager(cfg, skillsmgr.Options{
		ManagedDir: filepath.Join(*dir, "skills"),
	})
	var agents []string
	if strings.TrimSpace(*agentsFlag) != "" {
		for _, a := range strings.Split(*agentsFlag, ",") {
			if t := strings.TrimSpace(a); t != "" {
				agents = append(agents, t)
			}
		}
	}

	var (
		st  *protocol.MachineSkillsStatusResponse
		err error
	)
	switch sub {
	case "status":
		st, err = sm.Status()
	case "sync":
		st, err = sm.Sync(agents)
	case "uninstall":
		st, err = sm.Uninstall(agents)
	default:
		log.Fatalf("unknown skills subcommand %q (expected status, sync, or uninstall)", sub)
	}
	if err != nil {
		log.Fatalf("skills %s failed: %v", sub, err)
	}
	shortHash := st.BundleHash
	if len(shortHash) > 12 {
		shortHash = shortHash[:12]
	}
	fmt.Printf("Managed dir: %s (bundle=%s, needs_update=%v)\n", st.ManagedDir, shortHash, st.NeedsUpdate)
	if st.HydraCLIAvailable {
		fmt.Printf("hydra CLI: %s\n", st.HydraCLIPath)
	} else {
		fmt.Printf("hydra CLI: NOT FOUND in PATH\n")
	}
	for _, tg := range st.Targets {
		note := ""
		if tg.IsSymlinkDir {
			note = fmt.Sprintf(" -> %s", tg.ResolvedDir)
		}
		fmt.Printf("  %-10s enabled=%-5v status=%-13s dir=%s%s\n", tg.Agent, tg.Enabled, tg.Status, tg.SkillsDir, note)
	}
	for _, c := range st.Conflicts {
		fmt.Printf("  CONFLICT: %s\n", c)
	}
}

func runBotTrust(args []string) {
	fs := flag.NewFlagSet("bot-trust", flag.ExitOnError)
	dir := fs.String("dir", config.DefaultConfigDir(), "Hydra agent data directory")
	botID := fs.String("bot", "", "Bot ID to trust and activate")
	project := fs.String("project", "", "Project path (empty for Global scope)")
	_ = fs.Parse(args)
	if strings.TrimSpace(*botID) == "" {
		log.Fatalf("--bot is required")
	}
	cfg, err := config.Load(filepath.Join(*dir, "config.yaml"))
	if err != nil {
		log.Fatalf("load config: %v", err)
	}
	g, err := guard.New(cfg, filepath.Join(*dir, "audit.jsonl"))
	if err != nil {
		log.Fatalf("init control guard: %v", err)
	}
	st, err := taskhub.OpenStore(filepath.Join(*dir, "tasks.db"))
	if err != nil {
		log.Fatalf("open tasks db: %v", err)
	}
	defer st.Close()
	th := taskhub.NewManager(cfg, g, st, nil, taskhub.ManagerOptions{GlobalDir: *dir})
	summary, err := th.TrustBot(context.Background(), protocol.TrustBotRequest{
		ScopeRoot: strings.TrimSpace(*project),
		BotID:     strings.TrimSpace(*botID),
	}, "local-owner-cli")
	if err != nil {
		log.Fatalf("trust bot: %v", err)
	}
	fmt.Printf("Trusted bot %q (scope=%q, hash=%s)\n", summary.ID, summary.ScopeRoot, summary.ConfigHash[:12])
}

func runEnroll(args []string) {
	fs := flag.NewFlagSet("enroll", flag.ExitOnError)
	hubURL := fs.String("hub", "", "Hub base URL")
	token := fs.String("token", "", "One-time pairing token (deprecated for shared hosts; prefer --token-file, HYDRA_ENROLL_TOKEN, or interactive prompt)")
	tokenFile := fs.String("token-file", "", "Path to a regular file containing the one-time pairing token, or '-' to read from stdin")
	ownerFP := fs.String("owner-pubkey", "", "Pinned owner public key fingerprint")
	name := fs.String("name", "", "Machine display name")
	roots := fs.String("allowed-roots", "", "Comma-separated allowed project roots")
	dir := fs.String("config-dir", config.DefaultConfigDir(), "Config directory")
	hubTransportMode := fs.String("hub-transport", "", "Hub transport mode (direct|tailscale_uds|proxy)")
	tailscaleSocket := fs.String("tailscale-socket", "", "Private rootless Tailscale Unix socket path (for --hub-transport tailscale_uds)")
	tailscaleBin := fs.String("tailscale-bin", "", "Optional explicit tailscale CLI binary path (for --hub-transport tailscale_uds)")
	hubProxy := fs.String("hub-proxy", "", "Dedicated Hub proxy URL (http|https|socks5|socks5h; for --hub-transport proxy)")
	if err := fs.Parse(args); err != nil {
		log.Fatalf("parse flags: %v", err)
	}

	resolvedToken, err := resolveEnrollToken(enrollTokenSource{
		flagToken: *token,
		tokenFile: *tokenFile,
		getenv:    os.Getenv,
		stdin:     os.Stdin,
		stdinFile: os.Stdin,
		stderr:    os.Stderr,
	})
	if err != nil {
		log.Fatalf("enroll failed: %v", err)
	}

	var allowedRoots []string
	if *roots != "" {
		for _, r := range strings.Split(*roots, ",") {
			if t := strings.TrimSpace(r); t != "" {
				allowedRoots = append(allowedRoots, t)
			}
		}
	}
	hubTransport := hubdial.TransportConfig{
		Mode:            hubdial.Mode(*hubTransportMode),
		TailscaleSocket: *tailscaleSocket,
		TailscaleBin:    *tailscaleBin,
		ProxyURL:        *hubProxy,
	}
	cfg, err := config.Enroll(context.Background(), config.EnrollOptions{
		HubURL:                   *hubURL,
		Token:                    resolvedToken,
		ExpectedOwnerFingerprint: *ownerFP,
		MachineName:              *name,
		AllowedRoots:             allowedRoots,
		ConfigDir:                *dir,
		HubTransport:             hubTransport,
	})
	if err != nil {
		log.Fatalf("enroll failed: %v", err)
	}
	fmt.Printf("Enrolled successfully as machine_id=%s (%s)\nAllowed roots: %v\nConfig saved to %s\n", cfg.MachineID, cfg.MachineName, cfg.AllowedRoots, filepath.Join(*dir, "config.yaml"))
	if cfg.HasUnrestrictedRoot() {
		fmt.Fprintf(os.Stderr, "WARNING: allowed_roots includes unrestricted filesystem root (%v); restrict allowed_roots to explicit workspace directories\n", cfg.AllowedRoots)
	}
}

func runMode(args []string) {
	fs := flag.NewFlagSet("mode", flag.ExitOnError)
	dir := fs.String("config-dir", config.DefaultConfigDir(), "Config directory")
	if err := fs.Parse(args); err != nil {
		log.Fatalf("parse flags: %v", err)
	}
	if fs.NArg() != 1 {
		log.Fatalf("usage: agent-server mode [--config-dir <dir>] <control|readonly>")
	}
	mode := fs.Arg(0)
	if mode != config.ModeControl && mode != config.ModeReadOnly {
		log.Fatalf("invalid mode %q (must be control or readonly)", mode)
	}
	cfgPath := filepath.Join(*dir, "config.yaml")
	cfg, err := config.Load(cfgPath)
	if err != nil {
		log.Fatalf("load config: %v", err)
	}
	cfg.Mode = mode
	if err := config.Save(cfgPath, cfg); err != nil {
		log.Fatalf("save config: %v", err)
	}
	fmt.Printf("Machine mode updated to %s (restart agent-server or send signed RPC for live toggle)\n", mode)
}

func runServe(args []string) {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	dir := fs.String("config-dir", config.DefaultConfigDir(), "Config directory")
	updateMode := fs.String("update-mode", "", "Update network acceleration mode (direct|proxy|mirror; env HYDRA_UPDATE_MODE)")
	updateProxy := fs.String("update-proxy", "", "Proxy URL for updates (http|https|socks5|socks5h; env HYDRA_UPDATE_PROXY)")
	updateMirror := fs.String("update-mirror", "", "HTTPS mirror base URL for GitHub releases (env HYDRA_UPDATE_MIRROR)")
	noProxy := fs.String("no-proxy", "", "Comma-separated NO_PROXY hosts (env HYDRA_NO_PROXY)")
	peerEnabled := fs.Bool("peer-enabled", false, "Enable encrypted P2P Peer listener (supports zero-Hub standalone startup)")
	peerListen := fs.String("peer-listen", "", "P2P Peer TLS listen address (default :7331)")
	peerDiscoverable := fs.Bool("peer-discoverable", true, "Expose basic node metadata on GET /peer/info")
	if err := fs.Parse(args); err != nil {
		log.Fatalf("parse flags: %v", err)
	}

	visited := make(map[string]bool)
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

	cfgPath := filepath.Join(*dir, "config.yaml")
	cfg, priv, err := loadServeConfigAndKey(*dir, servePeerFlags{
		enabled:         *peerEnabled,
		enabledSet:      visited["peer-enabled"],
		listen:          *peerListen,
		listenSet:       visited["peer-listen"],
		discoverable:    *peerDiscoverable,
		discoverableSet: visited["peer-discoverable"],
	})
	if err != nil {
		log.Fatalf("%v", err)
	}
	if cfg.HasUnrestrictedRoot() {
		log.Printf("WARNING: machine %s (%s) is running with an unrestricted filesystem root in allowed_roots (%v); update %s to explicit workspace roots", cfg.MachineID, cfg.MachineName, cfg.AllowedRoots, cfgPath)
	} else if len(cfg.AllowedRoots) == 0 {
		log.Printf("WARNING: machine %s (%s) has empty allowed_roots in %s; workspace and file access will fail closed until allowed_roots is configured", cfg.MachineID, cfg.MachineName, cfgPath)
	}
	var cliNetOverride *updater.NetworkConfig
	if strings.TrimSpace(*updateMode) != "" ||
		strings.TrimSpace(*updateProxy) != "" ||
		strings.TrimSpace(*updateMirror) != "" ||
		strings.TrimSpace(*noProxy) != "" {
		cliNetOverride = &updater.NetworkConfig{
			Mode:      updater.NetworkMode(*updateMode),
			ProxyURL:  *updateProxy,
			MirrorURL: *updateMirror,
			NoProxy:   *noProxy,
		}
		effMode := updater.NetworkMode(strings.TrimSpace(string(cliNetOverride.Mode)))
		if effMode == updater.NetworkModeProxy && strings.TrimSpace(cliNetOverride.ProxyURL) == "" {
			cliNetOverride.ProxyURL = strings.TrimSpace(os.Getenv("HYDRA_UPDATE_PROXY"))
		}
		if effMode == updater.NetworkModeMirror && strings.TrimSpace(cliNetOverride.MirrorURL) == "" {
			cliNetOverride.MirrorURL = strings.TrimSpace(os.Getenv("HYDRA_UPDATE_MIRROR"))
		}
		if strings.TrimSpace(cliNetOverride.NoProxy) == "" {
			cliNetOverride.NoProxy = strings.TrimSpace(os.Getenv("HYDRA_NO_PROXY"))
		}
	}
	effectiveNetCfg, netSource := cfg.EffectiveNetworkConfig(cliNetOverride)
	if err := updater.ValidateNetworkConfig(effectiveNetCfg, false); err != nil {
		log.Fatalf("invalid network config (%s): %v", netSource, err)
	}
	g, err := guard.New(cfg, filepath.Join(*dir, "audit.jsonl"))
	if err != nil {
		log.Fatalf("init guard: %v", err)
	}
	cfgMgr := sysconfig.NewMachineConfigManager(sysconfig.MachineConfigManagerOptions{
		ConfigPath: cfgPath,
		Initial:    cfg,
		Guard:      g,
	})
	g.SetOnModeChange(cfgMgr.PersistMode)
	upd := updater.New(updater.Options{
		Role:          updater.RoleAgent,
		Repo:          cfg.UpdateRepo,
		ServiceLabel:  cfg.ServiceLabel,
		ServiceName:   cfg.ServiceName,
		LogPath:       filepath.Join(*dir, "logs", "self-update.log"),
		NetworkConfig: effectiveNetCfg,
	})
	netMgr := sysconfig.NewMachineNetworkManager(
		cfg.HubURL,
		effectiveNetCfg,
		netSource,
		cfgMgr.PersistNetwork,
		upd.SetNetworkConfig,
	)
	st, err := store.Open(filepath.Join(*dir, "state.db"))
	if err != nil {
		log.Fatalf("open state db: %v", err)
	}
	defer st.Close()

	tb := tmux.NewBridge()
	fileSvc := files.NewService(g, cfg.SecretDenyGlobs)
	tc := client.NewTunnelClient(cfg, priv, g, fileSvc)

	adapterList := []adapters.AgentAdapter{
		codex.New(strings.TrimSpace(os.Getenv("HYDRA_CODEX_SESSIONS_DIR")), ""),
		omp.New(strings.TrimSpace(os.Getenv("HYDRA_OMP_SESSIONS_DIR")), ""),
		kimi.New(strings.TrimSpace(os.Getenv("HYDRA_KIMI_DIR")), ""),
		agy.New(strings.TrimSpace(os.Getenv("HYDRA_AGY_BRAIN_DIR")), "").WithOrcaSessionsRoot(strings.TrimSpace(os.Getenv("HYDRA_ORCA_AGY_SESSIONS_DIR"))),
		opencode.New(strings.TrimSpace(os.Getenv("HYDRA_OPENCODE_DB_PATH")), ""),
		qwencode.New(strings.TrimSpace(os.Getenv("HYDRA_QWEN_DIR")), ""),
		claudeadapter.New(strings.TrimSpace(os.Getenv("HYDRA_CLAUDE_DIR")), ""),
	}
	mgr := watcher.NewManager(cfg, st, tb, adapterList, tc.EmitEvent)
	mgr.SetAuditFunc(g.RecordAudit)
	mgr.SetPolicyChecker(g)
	mgr.SetFileResolver(fileSvc)
	cpMgr := checkpoint.NewManager(filepath.Join(*dir, "checkpoints"), cfg.EffectiveCheckpoints(), g, cfg.SecretDenyGlobs)
	mgr.SetCheckpoints(cpMgr)

	secretStore := secrets.NewStore(*dir)
	claudeProfilesStore := secrets.NewClaudeProfilesStore(*dir)
	sockPath := filepath.Join(*dir, "run", "control.sock")
	runSockPath := filepath.Join(*dir, "run", "run.sock")
	driverExtraEnv := []string{"HYDRA_SOCK=" + sockPath}
	agyExtraEnv := append([]string(nil), driverExtraEnv...)
	if goruntime.GOOS == "linux" {
		agyExtraEnv = append(agyExtraEnv, accounts.AgyLinuxSSHConnectionEnv)
	}
	rtDrivers := []runtime.Driver{
		runtime.NewCodexDriver(runtime.CodexDriverOptions{DefaultBinary: "codex", ExtraEnv: driverExtraEnv, EnvProvider: buildDriverEnvProvider("codex", netMgr.RuntimeProxyEnv, secretStore)}),
		runtime.NewACPDriver(runtime.ACPDriverOptions{AgentType: "agy", DefaultBinary: "agy", ExtraEnv: agyExtraEnv, EnvProvider: buildDriverEnvProvider("agy", netMgr.RuntimeProxyEnv, secretStore)}),
		runtime.NewACPDriver(runtime.ACPDriverOptions{AgentType: "omp", DefaultBinary: "omp", ExtraEnv: driverExtraEnv, EnvProvider: buildDriverEnvProvider("omp", netMgr.RuntimeProxyEnv, secretStore)}),
		runtime.NewACPDriver(runtime.ACPDriverOptions{AgentType: "kimi-code", DefaultBinary: "kimi", ExtraEnv: driverExtraEnv, EnvProvider: buildDriverEnvProvider("kimi-code", netMgr.RuntimeProxyEnv, secretStore)}),
		runtime.NewACPDriver(runtime.ACPDriverOptions{AgentType: "opencode", DefaultBinary: "opencode", ACPArgs: []string{"acp"}, ExtraEnv: driverExtraEnv, EnvProvider: buildDriverEnvProvider("opencode", netMgr.RuntimeProxyEnv, secretStore)}),
		runtime.NewACPDriver(runtime.ACPDriverOptions{AgentType: "qwen-code", DefaultBinary: "qwen", ACPArgs: []string{"--acp"}, ExtraEnv: driverExtraEnv, EnvProvider: buildDriverEnvProvider("qwen-code", netMgr.RuntimeProxyEnv, secretStore)}),
		runtime.NewClaudeDriver(runtime.ClaudeDriverOptions{DefaultBinary: "claude", ExtraEnv: driverExtraEnv, EnvProvider: buildClaudeDriverEnvProvider(netMgr.RuntimeProxyEnv, secretStore, claudeProfilesStore)}),
	}
	var (
		rtMgr    *runtime.Manager
		cwMgrPtr atomic.Pointer[coworker.Manager]
	)
	rtMgr = runtime.NewManager(cfg, st, rtDrivers, runtime.ManagerCallbacks{
		OnSessionUpdated: func(evCtx context.Context, agentType, sessionID string) {
			mgr.NotifySessionStateChanged(evCtx, agentType, sessionID)
		},
		OnInteractionRequested: func(evCtx context.Context, ev protocol.InteractionRequestedEvent) {
			if _, suppress := classifyCoworkerInternalSession(cwMgrPtr.Load(), rtMgr, ev.AgentType, ev.SessionID); suppress {
				return
			}
			_ = tc.EmitEvent(evCtx, "session.interaction_requested", ev)
		},
		OnInteractionResolved: func(evCtx context.Context, ev protocol.InteractionResolvedEvent) {
			if _, suppress := classifyCoworkerInternalSession(cwMgrPtr.Load(), rtMgr, ev.AgentType, ev.SessionID); suppress {
				return
			}
			_ = tc.EmitEvent(evCtx, "session.interaction_resolved", ev)
		},
		OnLiveUpdate: func(evCtx context.Context, ev protocol.SessionLiveUpdateEvent) {
			cw := cwMgrPtr.Load()
			if isSetup, suppress := classifyCoworkerInternalSession(cw, rtMgr, ev.AgentType, ev.SessionID); suppress {
				if isSetup {
					cw.OnRuntimeLiveUpdate(ev)
				}
				return
			}
			_ = tc.EmitEvent(evCtx, "session.live_update", ev)
		},
		OnTurnFinished: func(evCtx context.Context, agentType, sessionID string, turnErr error) {
			if turnErr != nil {
				mgr.MarkNativeTurnFailed(evCtx, agentType, sessionID, turnErr.Error())
			} else {
				mgr.ClearNativeTurnError(agentType, sessionID)
			}
			mgr.TriggerScan(evCtx)
			if rtMgr == nil || !rtMgr.IsSessionBusy(agentType, sessionID) {
				mgr.ClearPendingUserMessages(agentType, sessionID)
			}
			mgr.OnNativeTurnFinished(evCtx, agentType, sessionID, turnErr)
		},
		Audit:                     g.RecordAudit,
		LookupSessionMeta:         mgr.LookupSessionMeta,
		LookupSessionAppDataDir:   mgr.LookupSessionAppDataDir,
		LookupSessionSeqWatermark: mgr.LookupSessionSeqWatermark,
		ScanSessionNow:            mgr.ScanSessionNow,
		CheckAdapterStillRunning:  mgr.IsAdapterBackgroundRunning,
	})
	if goruntime.GOOS == "windows" {
		log.Printf("Windows mode: running native CLI runtimes in-process (runtime-broker disabled)")
	} else {
		rtMgr.SetBrokerConfig(broker.SpawnOptions{
			ConfigDir:  *dir,
			SocketPath: broker.DefaultSocketPath(*dir),
			LockPath:   broker.DefaultLockPath(*dir),
		})
	}
	mgr.SetRuntime(rtMgr)

	taskStore, err := taskhub.OpenStore(filepath.Join(*dir, "tasks.db"))
	if err != nil {
		log.Fatalf("open tasks db: %v", err)
	}
	defer taskStore.Close()

	sessionReg := orch.NewSessionRegistry()

	thMgr := taskhub.NewManager(cfg, g, taskStore, rtMgr, taskhub.ManagerOptions{
		GlobalDir:                *dir,
		WorktreeDir:              filepath.Join(*dir, "worktrees"),
		SockPath:                 sockPath,
		RunSockPath:              runSockPath,
		TokenDir:                 filepath.Join(*dir, "run", "tokens"),
		CheckAdapterStillRunning: mgr.IsAdapterBackgroundRunning,
		SessionRegistry:          sessionReg,
		OnEvent: func(action string, payload any) {
			_ = tc.EmitEvent(context.Background(), action, payload)
		},
	})
	mgr.AddBackgroundIdleListener(thMgr.OnAdapterBackgroundIdle)
	skillsMgr := skillsmgr.NewManager(cfg, skillsmgr.Options{
		ManagedDir: filepath.Join(*dir, "skills"),
	})
	cfgMgr.SetRestartCapFn(func() *protocol.AgentRestartCapability {
		capView := upd.RestartCapability(rtMgr.ActiveSessionCount())
		return &capView
	})
	cliInstMgr := cliadmin.NewCLIInstallManager(cliadmin.CLIInstallManagerOptions{
		MachineID:       cfg.MachineID,
		HubURL:          cfg.HubURL,
		CacheDir:        *dir,
		ConfigManager:   cfgMgr,
		NetworkProvider: netMgr.Current,
		Guard:           g,
		EmitEvent:       tc.EmitEvent,
		OnCLIUpdated: func(cli string) {
			_, _ = rtMgr.RecycleIdleDriver(context.Background(), cli)
		},
	})
	accMgr := accounts.NewManager(accounts.ManagerOptions{
		MachineID:        cfg.MachineID,
		VaultDir:         filepath.Join(*dir, "accounts"),
		Config:           cfg.EffectiveAccounts(),
		CLIPolicies:      cfg.CLIPolicies,
		ProxyEnvProvider: netMgr.RuntimeProxyEnv,
		RecycleIdle:      rtMgr.RecycleIdleDriver,
		HasActiveTurns:   rtMgr.HasActiveTurns,
		IsCLIAllowed: func(cli string) bool {
			return g.ValidateCLIAndPath(cli, "") == nil
		},
		IsReadOnly: func() bool {
			return g.Mode() == config.ModeReadOnly
		},
		EmitEvent: tc.EmitEvent,
	})

	cwStore, err := coworker.OpenStore(filepath.Join(*dir, "coworkers.db"))
	if err != nil {
		log.Fatalf("open coworkers db: %v", err)
	}
	defer cwStore.Close()
	cwRoster := coworker.NewRoster(*dir, cwStore, g.FSPolicy())
	cwSockPath := filepath.Join(*dir, "coworker.sock")
	cwDefaultHardSec := parseCoworkerTurnStallHardSecEnv(os.Getenv("HYDRA_COWORKER_TURN_STALL_TIMEOUT_SEC"))
	cwMgr, err := coworker.NewManager(coworker.ManagerConfig{
		MachineID:               cfg.MachineID,
		GlobalDir:               *dir,
		SockPath:                cwSockPath,
		DefaultTurnStallHardSec: cwDefaultHardSec,
		Store:                   cwStore,
		Roster:           cwRoster,
		Runtime:          rtMgr,
		Files:            fileSvc,
		Guard:            g,
		SessionRegistry:  sessionReg,
		KnownProjectRoots: func() []string {
			var roots []string
			roots = append(roots, mgr.KnownProjectPaths()...)
			roots = append(roots, thMgr.KnownProjectRoots(context.Background())...)
			return roots
		},
		OnEvent: func(action string, payload any) {
			_ = tc.EmitEvent(context.Background(), action, payload)
		},
		OnNotifyOwner: func(roomID, title, body string) {
			_ = tc.EmitEvent(context.Background(), protocol.EventWorkroomNeedsAttention, protocol.WorkroomNeedsAttentionEvent{
				MachineID:   cfg.MachineID,
				MachineName: tc.MachineName(),
				RoomID:      roomID,
				Title:       title,
				Body:        body,
				Notify:      true,
			})
		},
	})
	if err != nil {
		log.Fatalf("init coworker manager: %v", err)
	}
	cwMgrPtr.Store(cwMgr)
	cfgMgr.SetOnApply(func(applyCtx context.Context, next *config.Config) []string {
		g.ApplyConfig(next)
		cwRoster.UpdatePolicy(g.FSPolicy())
		mgr.UpdateConfig(next)
		warnings := rtMgr.UpdateConfig(applyCtx, next)
		thMgr.UpdateConfig(next)
		accMgr.UpdateCLIPolicies(next.CLIPolicies)
		skillsMgr.UpdateEnabledCLIs(next.EnabledCLIs)
		cliInstMgr.InvalidateCache()
		tc.SetMachineName(next.MachineName)
		return warnings
	})
	g.SetAfterModeChange(func(mode string) {
		cwMgr.OnModeChange(mode)
		thMgr.OnModeChange(mode)
		cliInstMgr.OnModeChange(mode)
	})
	fileSvc.SetMountPolicy(cwMgr)
	rtMgr.SetProtectedSessionLookup(sessionReg.IsProtected)
	mgr.SetBotSessionLookup(sessionReg.IsOwnedSession)
	mgr.SetBotSessionResolver(thMgr.WorktreeDir(), sessionReg.ResolveSession)
	mgr.AddManagedWorktreeDirs(sessionReg.WorktreeDirs()...)
	mgr.SetInternalPathLookup(sessionReg.IsInternalPath)
	rpcwiring.RegisterAll(tc, rpcwiring.Dependencies{
		Config:             cfg,
		Guard:              g,
		State:              st,
		Tmux:               tb,
		Files:              fileSvc,
		Sessions:           mgr,
		Tasks:              thMgr,
		Skills:             skillsMgr,
		Accounts:           accMgr,
		Coworkers:          cwMgr,
		Updater:            upd,
		NetGet:             netMgr.View,
		NetSet:             netMgr.Update,
		MachineCfg:         cfgMgr,
		CLIInstall:         cliInstMgr,
		APIKeys:            secretStore,
		APIKeyRecycleIdle:  rtMgr.RecycleIdleDriver,
		ClaudeProfiles:     claudeProfilesStore,
		ClaudeRecycleIdle:  rtMgr.RecycleIdleDriver,
		ActiveSessionCount: rtMgr.ActiveSessionCount,
	})
	cwUdsSrv := coworker.NewUDSServer(cwSockPath, cwMgr)

	udsSrv := taskhub.NewUDSServer(sockPath, thMgr)
	runUdsSrv := taskhub.NewRunUDSServer(runSockPath, thMgr)

	sigCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithCancel(sigCtx)
	defer cancel()

	// Strict race-free startup sequence:
	// 0. Start optional P2P Peer listener + local admin channel early (before disk
	//    baseline scan) so DesktopGateway connects immediately without cold-start backoff.
	//    All RPC handlers & stores are already initialized and mutex-safe above.
	peerRT, err := startPeerRuntime(ctx, *dir, cfg, priv, g, tc, visited["peer-discoverable"])
	if err != nil {
		log.Fatalf("start peer runtime: %v", err)
	}
	// 1. Baseline scan + register known projects on TaskHub.
	mgr.InitBaseline(ctx)
	if existing, err := mgr.ListSessions(ctx); err == nil {
		seenProj := make(map[string]struct{})
		for _, s := range existing {
			if s.IsBot {
				continue
			}
			p := strings.TrimSpace(s.ProjectPath)
			if p == "" {
				continue
			}
			if _, ok := seenProj[p]; ok {
				continue
			}
			seenProj[p] = struct{}{}
			thMgr.RegisterProject(p)
		}
	}
	// 2. Attach to any existing detached runtime broker WITHOUT spawning a new one
	//    and WITHOUT replaying buffered frames yet.
	if err := rtMgr.AttachExisting(ctx); err != nil {
		log.Printf("warning: runtime broker attach: %v", err)
	}
	// 3. Start runtime background idle-eviction loop, CLI account keep-alive loop,
	//    and low-frequency 24h CLI update checker (cache-backed, disabled in test mode).
	rtMgr.Start(ctx)
	accMgr.Start(ctx)
	cliInstMgr.StartBackgroundUpdateChecker()
	// 4. Start TaskHub & Coworker Manager: rehydrates surviving Bot runs, tokens,
	//    active worktrees, and Workroom sessions (or aborts/freezes if ModeReadOnly).
	thMgr.Start(ctx)
	if err := cwMgr.Start(ctx); err != nil {
		log.Printf("warning: coworker manager start: %v", err)
	}
	// 5. Replay buffered broker frames & pending interactions now that TaskHub,
	//    Coworker Manager, and watcher listeners are active.
	rtMgr.ReplayBuffered(ctx)
	// 5b. Reconcile any open runtime_interaction asks whose runtime interactions
	//     no longer exist after broker attach & replay.
	thMgr.ReconcilePendingRuntimeAsks(ctx)
	// 6. Open UDS servers ONLY AFTER rehydration so retrying CLI calls never
	//    hit unhydrated run tokens. On Windows v1, local UDS servers are disabled
	//    (never falling back to unauthenticated loopback TCP).
	if goruntime.GOOS == "windows" {
		log.Printf("Windows mode: local UDS servers (taskhub/coworker) disabled in v1")
	} else {
		if err := udsSrv.Start(ctx); err != nil {
			log.Printf("warning: taskhub control UDS server failed to start (%s): %v", sockPath, err)
		}
		if err := runUdsSrv.Start(ctx); err != nil {
			log.Printf("warning: taskhub run UDS server failed to start (%s): %v", runSockPath, err)
		}
		if err := cwUdsSrv.Start(ctx); err != nil {
			log.Printf("warning: coworker UDS server failed to start (%s): %v", cwSockPath, err)
		}
	}

	// 7. Start watcher and optional Hub tunnel.
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		if err := mgr.Start(ctx); err != nil && ctx.Err() == nil {
			log.Printf("session watcher stopped: %v", err)
		}
	}()

	var runErr error
	if strings.TrimSpace(cfg.HubURL) != "" {
		log.Printf("agent-server %s (%s) connecting to %s", cfg.MachineID, cfg.MachineName, cfg.HubURL)
		runErr = tc.Run(ctx)
	} else {
		log.Printf("agent-server %s (%s) running in standalone P2P mode", cfg.MachineID, cfg.MachineName)
		<-ctx.Done()
	}
	cancel()
	peerRT.Close()
	cliInstMgr.Shutdown()
	accMgr.Stop()
	_ = cwUdsSrv.Close()
	_ = runUdsSrv.Close()
	_ = udsSrv.Close()
	cwMgr.Shutdown()
	if g.Mode() == config.ModeReadOnly {
		thMgr.Shutdown()
		mgr.Stop()
		rtMgr.Shutdown(context.Background())
	} else {
		thMgr.DetachShutdown()
		mgr.Stop()
		rtMgr.Detach()
	}
	wg.Wait()
	if runErr != nil && sigCtx.Err() == nil {
		log.Fatalf("tunnel stopped: %v", runErr)
	}
}

// buildDriverEnvProvider merges machine runtime proxy env with least-privilege
// per-CLI official API keys from secretStore so keys for CLI A are never
// exposed to CLI B.
func buildDriverEnvProvider(cliID string, proxyProvider func() []string, secretStore *secrets.Store) func() []string {
	return func() []string {
		var out []string
		if proxyProvider != nil {
			out = append(out, proxyProvider()...)
		}
		if secretStore != nil {
			out = append(out, secretStore.EnvForCLI(cliID)...)
		}
		return out
	}
}

// buildClaudeDriverEnvProvider merges machine runtime proxy env with the active
// Claude Code Provider Profile (falling back to cli_env.json ANTHROPIC_API_KEY
// only when the built-in "official" profile is active, preventing dual-auth conflicts).
func buildClaudeDriverEnvProvider(
	proxyProvider func() []string,
	secretStore *secrets.Store,
	claudeProfiles *secrets.ClaudeProfilesStore,
) func() []string {
	return func() []string {
		var out []string
		if proxyProvider != nil {
			out = append(out, proxyProvider()...)
		}
		if claudeProfiles != nil {
			out = append(out, claudeProfiles.EnvForClaude(secretStore)...)
		} else if secretStore != nil {
			out = append(out, secretStore.EnvForCLI("claude")...)
		}
		return out
	}
}

// classifyCoworkerInternalSession determines whether a runtime callback event
// belongs to an active ephemeral 1v1 Setup Session (including the early
// CreateSession startup window before setupBySessionKey is populated, identified
// via IsCoworkerConfigPath). Normal Workroom member sessions running in
// workrooms/<id>/scratch or workroom-worktrees/<id>/<member> are NOT matched so
// embedded Member Live View continues receiving live updates and interactions.
func classifyCoworkerInternalSession(cw *coworker.Manager, rtMgr *runtime.Manager, agentType, sessionID string) (isSetup bool, suppressMain bool) {
	if cw == nil {
		return false, false
	}
	if cw.IsSetupSession(agentType, sessionID) {
		return true, true
	}
	if rtMgr != nil && cw.IsCoworkerConfigPath(rtMgr.SessionProjectPath(agentType, sessionID)) {
		return false, true
	}
	return false, false
}

// parseCoworkerTurnStallHardSecEnv parses HYDRA_COWORKER_TURN_STALL_TIMEOUT_SEC
// strictly in integer seconds and clamps to [60, 3600] BEFORE any time.Duration
// multiplication so huge integers can never overflow int64 nanoseconds.
func parseCoworkerTurnStallHardSecEnv(raw string) int {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return coworker.DefaultTurnStallHardSec
	}
	secs, err := strconv.Atoi(trimmed)
	if err != nil || secs <= 0 {
		log.Printf("WARNING: ignoring invalid HYDRA_COWORKER_TURN_STALL_TIMEOUT_SEC=%q; using default %ds", trimmed, coworker.DefaultTurnStallHardSec)
		return coworker.DefaultTurnStallHardSec
	}
	if secs < coworker.MinTurnStallHardSec {
		log.Printf("WARNING: HYDRA_COWORKER_TURN_STALL_TIMEOUT_SEC=%d is below minimum %ds; clamping to %ds", secs, coworker.MinTurnStallHardSec, coworker.MinTurnStallHardSec)
		return coworker.MinTurnStallHardSec
	}
	if secs > coworker.MaxTurnStallHardSec {
		log.Printf("WARNING: HYDRA_COWORKER_TURN_STALL_TIMEOUT_SEC=%d exceeds maximum %ds; capping at %ds", secs, coworker.MaxTurnStallHardSec, coworker.MaxTurnStallHardSec)
		return coworker.MaxTurnStallHardSec
	}
	return secs
}
