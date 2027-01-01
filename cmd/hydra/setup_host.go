package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

func findSiblingOrPathBinary(explicit, name string) (string, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		if err := tailscale.ValidateBinaryPath(trimmed); err != nil {
			return "", err
		}
		if strings.ContainsRune(trimmed, filepath.Separator) {
			if !procutil.IsRunnableBinary(trimmed) {
				return "", fmt.Errorf("%s binary %q not found or not executable", name, trimmed)
			}
			return trimmed, nil
		}
		resolved, err := exec.LookPath(trimmed)
		if err != nil {
			return "", fmt.Errorf("%s binary %q not found in PATH: %w", name, trimmed, err)
		}
		return resolved, nil
	}
	if exe, err := os.Executable(); err == nil {
		siblingName := name
		if runtime.GOOS == "windows" && !strings.HasSuffix(strings.ToLower(siblingName), ".exe") {
			siblingName += ".exe"
		}
		sibling := filepath.Join(filepath.Dir(exe), siblingName)
		if procutil.IsRunnableBinary(sibling) {
			return sibling, nil
		}
	}
	if resolved, err := exec.LookPath(name); err == nil {
		return resolved, nil
	}
	return "", fmt.Errorf("%s binary not found next to hydra or in PATH (pass --%s-bin)", name, strings.Split(name, "-")[0])
}

func detectLaptopHost(ctx context.Context) (bool, string) {
	switch runtime.GOOS {
	case "darwin":
		cmdCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		pmCmd := exec.CommandContext(cmdCtx, "pmset", "-g", "batt")
		pmCmd.Env = tailscale.SanitizedSubprocessEnv(os.Environ())
		out, err := pmCmd.Output()
		if err == nil && strings.Contains(string(out), "InternalBattery") {
			return true, "macOS InternalBattery"
		}
	case "linux":
		matches, _ := filepath.Glob("/sys/class/power_supply/BAT*")
		if len(matches) > 0 {
			return true, "Linux battery " + filepath.Base(matches[0])
		}
	}
	return false, ""
}

func detectLinuxPersistence(ctx context.Context, username string) persistenceInfo {
	info := persistenceInfo{Checked: true}
	if runtime.GOOS != "linux" {
		info.Detail = "non-Linux host"
		return info
	}

	sysCtx, cancelSys := context.WithTimeout(ctx, 2*time.Second)
	sysCmd := exec.CommandContext(sysCtx, "systemctl", "--user", "is-system-running")
	sysCmd.Env = tailscale.SanitizedSubprocessEnv(os.Environ())
	sysOut, sysErr := sysCmd.CombinedOutput()
	cancelSys()
	sysState := strings.TrimSpace(string(sysOut))
	if sysErr == nil || sysState == "running" || sysState == "degraded" {
		info.SystemdUserActive = true
	}

	if strings.TrimSpace(username) != "" && tailscale.ValidateArg("username", username) == nil {
		logCtx, cancelLog := context.WithTimeout(ctx, 2*time.Second)
		logCmd := exec.CommandContext(logCtx, "loginctl", "show-user", username, "-p", "Linger")
		logCmd.Env = tailscale.SanitizedSubprocessEnv(os.Environ())
		logOut, logErr := logCmd.CombinedOutput()
		cancelLog()
		trimmedLog := strings.TrimSpace(string(logOut))
		if logErr == nil && strings.EqualFold(trimmedLog, "Linger=yes") {
			info.LingerEnabled = true
		} else if trimmedLog != "" {
			info.Detail = trimmedLog
		}
	}
	return info
}

func printPersistenceGuidance(
	stdout, stderr io.Writer,
	pers persistenceInfo,
	username string,
	rootless bool,
	tailscaledBin string,
	socketPath string,
	statePath string,
	agentBin string,
	configDir string,
) {
	_, _ = fmt.Fprintln(stdout, "")
	if pers.SystemdUserActive && pers.LingerEnabled {
		_, _ = fmt.Fprintln(stdout, "Persistence: systemd --user is active with Linger=yes (services survive SSH logout).")
		_, _ = fmt.Fprintln(stdout, "You can manage agent-server with ./scripts/install-agent-service.sh or `systemctl --user`.")
		return
	}

	if username == "" {
		username = "$USER"
	}
	_, _ = fmt.Fprintf(stderr, "WARNING: Persistent background services are NOT guaranteed after SSH logout (systemd_user=%v, linger=%v).\n", pers.SystemdUserActive, pers.LingerEnabled)
	_, _ = fmt.Fprintln(stderr, "         Exiting your SSH session may terminate tailscaled and agent-server.")
	_, _ = fmt.Fprintln(stdout, "Fallback persistence with detached tmux (no sudo required):")
	if rootless {
		daemon := strings.TrimSpace(tailscaledBin)
		if daemon == "" {
			if found, err := tailscale.FindDaemonBinary(""); err == nil {
				daemon = found
			} else {
				daemon = "tailscaled"
			}
		}
		_, _ = fmt.Fprintf(stdout, "  tmux new-session -d -s hydra-ts %s --tun=userspace-networking %s %s\n",
			shellSingleQuote(daemon),
			shellSingleQuote("--socket="+filepath.Clean(socketPath)),
			shellSingleQuote("--state="+filepath.Clean(statePath)),
		)
	}
	_, _ = fmt.Fprintf(stdout, "  tmux new-session -d -s hydra-agent %s serve --config-dir %s\n",
		shellSingleQuote(agentBin),
		shellSingleQuote(configDir),
	)
	_, _ = fmt.Fprintf(stdout, "If a server administrator is available, ask them to enable systemd user lingering:\n  sudo loginctl enable-linger %s\n", shellSingleQuote(username))
}

func resolveCurrentUsername() string {
	if u, err := user.Current(); err == nil && strings.TrimSpace(u.Username) != "" {
		return strings.TrimSpace(u.Username)
	}
	return strings.TrimSpace(os.Getenv("USER"))
}

func promptLine(r *bufio.Reader, out io.Writer, prompt string) (string, error) {
	if out != nil && prompt != "" {
		_, _ = fmt.Fprint(out, prompt)
	}
	line, err := r.ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	if errors.Is(err, io.EOF) && len(line) == 0 {
		return "", io.EOF
	}
	return strings.TrimRight(line, "\r\n"), nil
}

func sanitizeFilePathArg(name, raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%s must not be empty", name)
	}
	if hasControlCharsSetup(trimmed) {
		return "", fmt.Errorf("%s must not contain control characters", name)
	}
	if strings.HasPrefix(trimmed, "-") {
		return "", fmt.Errorf("%s must not start with '-'", name)
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", fmt.Errorf("resolve %s: %w", name, err)
	}
	return filepath.Clean(abs), nil
}

func shellSingleQuote(v string) string {
	clean := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, v)
	return "'" + strings.ReplaceAll(clean, "'", "'\\''") + "'"
}

func hasControlCharsSetup(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}
