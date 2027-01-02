package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"
	_ "time/tzdata"

	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/version"
)

type kvList []string

func (k *kvList) String() string { return strings.Join(*k, ",") }
func (k *kvList) Set(v string) error {
	*k = append(*k, v)
	return nil
}

func usage() {
	fmt.Fprintf(os.Stderr, `hydra — Local CLI for Hydra Autonomous Bots & Typed Task Hub

Global flags (before subcommand):
  --sock <path>        Path to agent-server Unix socket (default: $HYDRA_SOCK or ~/.hydra/run/control.sock)
  --token-file <path>  Path to 0600 Bot run token file (default: $HYDRA_RUN_TOKEN_FILE; recommended over --token)
  --token <token>      Bot run token (default: $HYDRA_RUN_TOKEN)
  --json               Emit raw JSON output

Commands:
  bot list [--project <path>]
  bot schema
  bot init --pack <solo|dev-pr-flow|feature-branch-flow|cron-ops|pr-ci-hardened> [--project <path>]
  bot validate [--project <path>]
  bot memory <bot-id> [--project <path>]

  task-type list [--project <path>]

  task-group create --title <title> [--project <path>] [--description <desc>]
                    [--context k=v]... [--limit bot=n]...
  task-group submit <tg-id>
  task-group list [--project <path>] [--scope <all|global|project>] [--status <s>] [--include-archived]
  task-group status <tg-id>

  task create --type <type> --title <title> [--project <path>] [--task-group <tg-id>] [--bot <id>]
              [--field k=v]... [--body <md> | --body-file <path>]
              [--depends-on <id>]... [--depends-mode <task|chain>] [--depends-on-chain <id>]...
              [--grant-workspace <mode>] [--grant-approval-complete]
              [--model <id>] [--effort <low|medium|high|xhigh>]
  task list [--project <path>] [--scope <all|global|project>] [--task-group <tg-id>] [--status <s>] [--root <id>]
  task status <task-id>
  task trace <task-id>
  task metrics [--project <path>]

  Bot run-control commands (require --token-file, --token, or $HYDRA_RUN_TOKEN):
  task progress --message <text>
  task emit --type <type> --title <title> [--field k=v]... [--body <md> | --body-file <path>]
  task ask --prompt <text> [--option <label>]...
  task complete --summary <text> [--deliverable k=v]...

  worktree list [--project <path>]

  Coworker Workroom commands (uses --ctx <path> / $HYDRA_COWORKER_CTX, or $HYDRA_COWORKER_SOCK, $HYDRA_WORKROOM_ID, $HYDRA_COWORKER_ID, $HYDRA_ROOM_TOKEN):
  coworker [--ctx <path>] send --to <@id[,@id|@all|@lead|@owner]> [--ref <msg-id>] [--kind <message|handoff|escalation>] [--body <md> | --body-file <path> | <message>]
  coworker [--ctx <path>] inbox [--peek] [--limit <n>]
  coworker [--ctx <path>] history [--limit <n>] [--before <msg-id>] [--sender <id>] [--json]
  coworker [--ctx <path>] show <msg-id> [--max-bytes <n>] [--json]
  coworker [--ctx <path>] refresh --summary <md> [--continue <prompt>]
  coworker [--ctx <path>] memory [show | append [--body-file <path>] | edit --expected-hash <sha256> [--body-file <path>]]  (alias: replace)
  coworker [--ctx <path>] room-memory [show | append [--body-file <path>] | edit --expected-hash <sha256> [--body-file <path>]]  (alias: replace)
  coworker [--ctx <path>] schedule <list|create|update|pause|resume|delete> [flags]
  coworker [--ctx <path>] skill <list|read> [flags]
  coworker [--ctx <path>] idle [--note <reason>]
  coworker [--ctx <path>] complete --summary <md>

  Tailscale & Onboarding commands:
  setup --role <hub|worker> [--rootless] [--yes] [...]
  tailscale status [--socket <path>] [--tailscale-bin <path>] [--json]
  tailscale acl [--hub-host <dns>] [--https-port <443>] [--worker-tag <tag:hydra-worker>]
  cli-admin <specs|status|check-updates|install|update> [flags]

  P2P Peer Pairing commands:
  pair [--config-dir <dir>] [--ttl 5m] [--wait]
  peer <status|discoverable <on|off>|revoke <controller-id>> [--config-dir <dir>]

  version

Note: Privileged admin operations (trusting bots, cancelling/retrying/purging tasks,
editing MEMORY.md, cleaning worktrees) require Owner Ed25519 sign-off in Web UI
or physical local 'agent-server bot-trust'.
`)
}

func parseKVFields(items []string) map[string]any {
	out := make(map[string]any, len(items))
	for _, kv := range items {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		k := strings.TrimSpace(kv[:idx])
		v := strings.TrimSpace(kv[idx+1:])
		if strings.HasPrefix(v, "[") || strings.HasPrefix(v, "{") || v == "true" || v == "false" {
			var parsed any
			if json.Unmarshal([]byte(v), &parsed) == nil {
				out[k] = parsed
				continue
			}
		}
		out[k] = v
	}
	return out
}

func parseKVStrings(items []string) map[string]string {
	out := make(map[string]string, len(items))
	for _, kv := range items {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		out[strings.TrimSpace(kv[:idx])] = strings.TrimSpace(kv[idx+1:])
	}
	return out
}

func parseKVLimits(items []string) (map[string]int, error) {
	if len(items) == 0 {
		return nil, nil
	}
	out := make(map[string]int, len(items))
	for _, kv := range items {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			return nil, fmt.Errorf("invalid --limit %q (expected bot=n)", kv)
		}
		k := strings.TrimSpace(kv[:idx])
		v := strings.TrimSpace(kv[idx+1:])
		if k == "" {
			return nil, fmt.Errorf("invalid --limit %q: bot id must not be empty", kv)
		}
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("invalid --limit %q: limit must be a non-negative integer", kv)
		}
		out[k] = n
	}
	return out, nil
}

func main() {
	if err := fssec.HardenDLLSearchPath(); err != nil {
		fmt.Fprintf(os.Stderr, "warning: harden DLL search path: %v\n", err)
	}
	globalFS := flag.NewFlagSet("hydra", flag.ContinueOnError)
	sock := globalFS.String("sock", defaultSockPath(), "Unix socket path")
	tokenFile := globalFS.String("token-file", defaultRunTokenFile(), "Path to Bot run token file")
	token := globalFS.String("token", strings.TrimSpace(os.Getenv("HYDRA_RUN_TOKEN")), "Bot run token")
	asJSON := globalFS.Bool("json", false, "JSON output")
	showVersion := globalFS.Bool("version", false, "Print version information")
	globalFS.Usage = usage

	if err := globalFS.Parse(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			os.Exit(0)
		}
		os.Exit(2)
	}
	args := globalFS.Args()
	if *showVersion || (len(args) >= 1 && args[0] == "version") {
		if *asJSON {
			b, _ := json.MarshalIndent(version.Current(), "", "  ")
			fmt.Println(string(b))
		} else {
			fmt.Println(version.Current().String())
		}
		return
	}
	if dispatchOfflineSubcommand(args, *asJSON) {
		return
	}
	if len(args) < 2 {
		usage()
		os.Exit(2)
	}

	explicitFlags := make(map[string]bool)
	globalFS.Visit(func(f *flag.Flag) {
		explicitFlags[f.Name] = true
	})

	if args[0] == "coworker" {
		if err := runCoworkerCmd(args[1:], coworkerGlobalOverrides{
			sockSet:      explicitFlags["sock"],
			sock:         *sock,
			tokenFileSet: explicitFlags["token-file"],
			tokenFile:    *tokenFile,
			tokenSet:     explicitFlags["token"],
			token:        *token,
			asJSON:       *asJSON,
		}); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		return
	}

	resolvedToken := *token
	if strings.TrimSpace(*tokenFile) != "" {
		b, err := os.ReadFile(strings.TrimSpace(*tokenFile))
		if err != nil {
			fmt.Fprintf(os.Stderr, "error: read --token-file: %v\n", err)
			os.Exit(1)
		}
		resolvedToken = strings.TrimSpace(string(b))
	}

	c := newCLIClient(*sock, resolvedToken, *asJSON)
	var err error

	switch args[0] {
	case "bot":
		err = runBotCmd(c, args[1], args[2:])
	case "task-type":
		err = runTaskTypeCmd(c, args[1], args[2:])
	case "task-group":
		err = runTaskGroupCmd(c, args[1], args[2:])
	case "task":
		err = runTaskCmd(c, args[1], args[2:])
	case "worktree":
		err = runWorktreeCmd(c, args[1], args[2:])
	default:
		usage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}
