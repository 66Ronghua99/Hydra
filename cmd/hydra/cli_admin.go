package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/66Ronghua99/Hydra/internal/agent/cliadmin"
)

func dispatchOfflineSubcommand(args []string, globalJSON bool) bool {
	if len(args) == 0 {
		return false
	}
	var err error
	switch args[0] {
	case "setup":
		err = runSetupCmd(args[1:], defaultSetupDeps())
	case "tailscale":
		err = runTailscaleCmd(args[1:], globalJSON, os.Stdout, os.Stderr)
	case "cli-admin":
		err = runCLIAdminCmd(args[1:], globalJSON, os.Stdout, os.Stderr)
	case "pair":
		err = runPairCmd(args[1:], globalJSON, os.Stdout, os.Stderr)
	case "peer":
		err = runPeerCmd(args[1:], globalJSON, os.Stdout, os.Stderr)
	default:
		return false
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
	return true
}

func runCLIAdminCmd(args []string, globalJSON bool, stdout, stderr io.Writer) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if globalJSON && len(args) > 0 {
		hasJSON := false
		for _, a := range args {
			if a == "--json" || a == "-json" {
				hasJSON = true
				break
			}
		}
		if !hasJSON {
			args = append(append([]string(nil), args...), "--json")
		}
	}
	return cliadmin.RunCLIAdmin(ctx, args, stdout, stderr)
}
