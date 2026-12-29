package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"text/tabwriter"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
)

const (
	defaultRuntimeStatusTimeout  = 5 * time.Second
	defaultRuntimeKillAllTimeout = 15 * time.Second
	runtimeKillAllWaitTimeout    = 3 * time.Second
)

func runRuntimeBroker(args []string) {
	sigCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := execRuntimeBroker(sigCtx, args); err != nil {
		log.Fatalf("runtime-broker failed: %v", err)
	}
}

func execRuntimeBroker(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("runtime-broker", flag.ContinueOnError)
	dir := fs.String("config-dir", config.DefaultConfigDir(), "Config directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("usage: agent-server runtime-broker [--config-dir <dir>]")
	}

	srv, err := broker.NewServer(broker.Options{
		ConfigDir:            *dir,
		EnforceProdTTLBounds: true,
	})
	if err != nil {
		return fmt.Errorf("init runtime broker: %w", err)
	}
	return srv.Serve(ctx)
}

func runRuntime(args []string) {
	if len(args) < 1 {
		log.Fatalf("usage: agent-server runtime <status|kill-all> [--config-dir <dir>] [--json]")
	}
	sub := args[0]
	var err error
	switch sub {
	case "status":
		err = execRuntimeStatus(context.Background(), args[1:], os.Stdout)
	case "kill-all":
		err = execRuntimeKillAll(context.Background(), args[1:], os.Stdout)
	default:
		log.Fatalf("unknown runtime subcommand %q (expected status or kill-all)", sub)
	}
	if err != nil {
		log.Fatalf("runtime %s failed: %v", sub, err)
	}
}

type runtimeBrokerTarget struct {
	label    string
	sockPath string
}

func runtimeBrokerTargets(configDir string) []runtimeBrokerTarget {
	return []runtimeBrokerTarget{
		{label: "runtime-broker", sockPath: broker.DefaultSocketPath(configDir)},
		{label: "runtime-broker (bot)", sockPath: broker.DefaultBotSocketPath(configDir)},
	}
}

type runtimeBrokerStatusJSON struct {
	Running bool `json:"running"`
	*broker.BrokerStatus
}

type runtimeCombinedStatusJSON struct {
	Running bool `json:"running"`
	*broker.BrokerStatus
	BotBroker *runtimeBrokerStatusJSON `json:"bot_broker,omitempty"`
}

func writeBrokerStatusText(out io.Writer, label string, st *broker.BrokerStatus) error {
	if st == nil {
		_, err := fmt.Fprintf(out, "%s: not running\n", label)
		return err
	}
	var uptime time.Duration
	if st.StartedAt > 0 {
		uptime = time.Since(time.Unix(st.StartedAt, 0)).Truncate(time.Second)
		if uptime < 0 {
			uptime = 0
		}
	}
	if _, err := fmt.Fprintf(out, "%s: running (pid=%d, uptime=%s, procs=%d)\n", label, st.BrokerPID, uptime, len(st.Procs)); err != nil {
		return err
	}
	if len(st.Procs) == 0 {
		_, err := fmt.Fprintln(out, "  (no managed CLI processes)")
		return err
	}

	tw := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "PROC_ID\tPID\tSESSIONS\tACTIVE_TURNS\tBUFFERED_BYTES\tBUFFERED_FRAMES")
	for _, p := range st.Procs {
		_, _ = fmt.Fprintf(
			tw,
			"%s\t%d\t%d\t%d\t%d\t%d\n",
			p.ProcID,
			p.PID,
			len(p.Sessions),
			countActiveTurns(p.Sessions),
			p.BufferedBytes,
			p.BufferedFrames,
		)
	}
	return tw.Flush()
}

func execRuntimeStatus(ctx context.Context, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("runtime status", flag.ContinueOnError)
	dir := fs.String("config-dir", config.DefaultConfigDir(), "Config directory")
	asJSON := fs.Bool("json", false, "Emit raw JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("usage: agent-server runtime status [--config-dir <dir>] [--json]")
	}

	callCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		callCtx, cancel = context.WithTimeout(ctx, defaultRuntimeStatusTimeout)
		defer cancel()
	}

	targets := runtimeBrokerTargets(*dir)
	statuses := make([]*broker.BrokerStatus, len(targets))
	var errs []error
	for i, target := range targets {
		st, err := broker.QueryStatus(callCtx, target.sockPath)
		if err != nil {
			if broker.IsUnavailableErr(err) {
				continue
			}
			errs = append(errs, fmt.Errorf("query %s (%s): %w", target.label, target.sockPath, err))
			continue
		}
		statuses[i] = st
	}
	if len(errs) > 0 {
		return errors.Join(errs...)
	}

	humanSt := statuses[0]
	botSt := statuses[1]

	if *asJSON {
		payload := runtimeCombinedStatusJSON{
			Running:      humanSt != nil || botSt != nil,
			BrokerStatus: humanSt,
			BotBroker: &runtimeBrokerStatusJSON{
				Running:      botSt != nil,
				BrokerStatus: botSt,
			},
		}
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		enc.SetEscapeHTML(false)
		return enc.Encode(payload)
	}

	for i, target := range targets {
		if err := writeBrokerStatusText(out, target.label, statuses[i]); err != nil {
			return err
		}
	}
	return nil
}

func execRuntimeKillAll(ctx context.Context, args []string, out io.Writer) error {
	fs := flag.NewFlagSet("runtime kill-all", flag.ContinueOnError)
	dir := fs.String("config-dir", config.DefaultConfigDir(), "Config directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("usage: agent-server runtime kill-all [--config-dir <dir>]")
	}

	callCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		callCtx, cancel = context.WithTimeout(ctx, defaultRuntimeKillAllTimeout)
		defer cancel()
	}

	var errs []error
	for _, target := range runtimeBrokerTargets(*dir) {
		// Strictly communicate over the broker's Unix domain socket (verified via SO_PEERCRED);
		// never resort to broad PID/process-name kills that could touch unrelated host processes.
		client, _, err := broker.Dial(callCtx, target.sockPath, broker.ClientHandlers{})
		if err != nil {
			if broker.IsUnavailableErr(err) {
				_, _ = fmt.Fprintf(out, "%s: not running\n", target.label)
				continue
			}
			errs = append(errs, fmt.Errorf("connect to %s (%s): %w", target.label, target.sockPath, err))
			continue
		}
		killErr := client.KillAll(callCtx, true)
		_ = client.Close()
		if killErr != nil {
			errs = append(errs, fmt.Errorf("kill-all %s: %w", target.label, killErr))
			continue
		}
		_ = broker.WaitUnavailable(callCtx, target.sockPath, runtimeKillAllWaitTimeout)
		_, _ = fmt.Fprintf(out, "%s: terminated all managed CLI processes and stopped broker\n", target.label)
	}
	if len(errs) > 0 {
		return errors.Join(errs...)
	}
	return nil
}

type brokerSessionMetaLite struct {
	ActiveTurn   bool   `json:"active_turn"`
	TurnActive   bool   `json:"turn_active"`
	ActiveTurnID string `json:"active_turn_id"`
}

func countActiveTurns(sessions map[string]json.RawMessage) int {
	active := 0
	for _, raw := range sessions {
		if len(raw) == 0 {
			continue
		}
		var meta brokerSessionMetaLite
		if json.Unmarshal(raw, &meta) != nil {
			continue
		}
		if meta.ActiveTurn || meta.TurnActive || strings.TrimSpace(meta.ActiveTurnID) != "" {
			active++
		}
	}
	return active
}
