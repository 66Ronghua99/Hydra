//go:build unix

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestSetupHubRootlessRejected(t *testing.T) {
	var stdout, stderr bytes.Buffer
	err := runSetupCmd(
		[]string{"--role", "hub", "--rootless"},
		setupDeps{
			stdin:  strings.NewReader(""),
			stdout: &stdout,
			stderr: &stderr,
		},
	)
	if err == nil {
		t.Fatalf("expected --role hub --rootless to fail closed")
	}
	if !strings.Contains(err.Error(), "shared no-sudo Linux") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestValidateAllowedRootsGuardrails(t *testing.T) {
	base, err := os.MkdirTemp("/tmp", "hs-roots-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer os.RemoveAll(base)

	projectDir := filepath.Join(base, "myproj")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	// '/' must always be rejected (standard & rootless).
	if _, err := validateAllowedRoots([]string{"/"}, false); err == nil {
		t.Fatalf("expected '/' rejected in standard mode")
	}
	if _, err := validateAllowedRoots([]string{"/"}, true); err == nil {
		t.Fatalf("expected '/' rejected in rootless mode")
	}

	// Broad shared directories must be rejected in rootless mode.
	for _, broad := range []string{"/tmp", "/var", "/etc"} {
		if _, statErr := os.Stat(broad); statErr == nil {
			if _, err := validateAllowedRoots([]string{broad}, true); err == nil {
				t.Fatalf("expected %q rejected in rootless mode", broad)
			}
		}
	}

	// Symlink to /tmp must be rejected in rootless mode.
	linkToTmp := filepath.Join(base, "link-tmp")
	if err := os.Symlink("/tmp", linkToTmp); err != nil {
		t.Fatalf("Symlink: %v", err)
	}
	if _, err := validateAllowedRoots([]string{linkToTmp}, true); err == nil {
		t.Fatalf("expected symlink to /tmp rejected in rootless mode")
	}

	// Dedicated user project directory must be accepted.
	got, err := validateAllowedRoots([]string{projectDir}, true)
	if err != nil {
		t.Fatalf("expected projectDir accepted: %v", err)
	}
	if len(got) != 1 || got[0] != projectDir {
		t.Fatalf("got %v, want [%s]", got, projectDir)
	}
}

func TestTailscaleStatusAndACL(t *testing.T) {
	base, err := os.MkdirTemp("/tmp", "hs-st-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer os.RemoveAll(base)

	privDir := filepath.Join(base, "ts")
	if err := os.MkdirAll(privDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	_ = os.Chmod(privDir, 0o700)
	sockPath := filepath.Join(privDir, "tailscaled.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("net.Listen unix: %v", err)
	}
	defer ln.Close()

	fakeTS := filepath.Join(base, "tailscale")
	stubScript := `#!/bin/sh
case "$*" in
  *"serve status --json"*)
    printf '%s\n' '{"AllowFunnel":{"hydra-mac.tail1234.ts.net:443":true},"Web":{"hydra-mac.tail1234.ts.net:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8080"}}}}}'
    ;;
  *"status --json"*)
    printf '%s\n' '{"BackendState":"Running","MagicDNSSuffix":"tail1234.ts.net","CertDomains":["hydra-mac.tail1234.ts.net"],"CurrentTailnet":{"MagicDNSEnabled":true,"MagicDNSSuffix":"tail1234.ts.net"},"Self":{"ID":"self1","HostName":"hydra-mac","DNSName":"hydra-mac.tail1234.ts.net.","TailscaleIPs":["100.64.0.1"],"OS":"macOS","Online":true},"Peer":{"p1":{"ID":"p1","HostName":"gpu-box","DNSName":"gpu-box.tail1234.ts.net.","TailscaleIPs":["100.64.0.2"],"OS":"linux","Online":true,"Tags":["tag:hydra-worker"]}}}'
    ;;
  *)
    exit 1
    ;;
esac
`
	if err := os.WriteFile(fakeTS, []byte(stubScript), 0o700); err != nil {
		t.Fatalf("WriteFile fakeTS: %v", err)
	}

	// JSON status in rootless UDS mode with Funnel enabled.
	var stdout, stderr bytes.Buffer
	if err := runTailscaleCmd([]string{"status", "--socket", sockPath, "--tailscale-bin", fakeTS, "--json"}, false, &stdout, &stderr); err != nil {
		t.Fatalf("tailscale status --json failed: %v", err)
	}
	var report tailscaleStatusReport
	if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
		t.Fatalf("unmarshal report: %v\n%s", err, stdout.String())
	}
	if report.Mode != "rootless_uds" || !report.Running || !report.LoggedIn || !report.MagicDNSEnabled || !report.HTTPSEnabled {
		t.Fatalf("unexpected report: %+v", report)
	}
	if !report.FunnelEnabled || report.FunnelWarning == "" {
		t.Fatalf("expected FunnelEnabled=true and FunnelWarning set, got %+v", report)
	}
	if report.SocketHealth == nil || !report.SocketHealth.PrivateOK {
		t.Fatalf("expected SocketHealth.PrivateOK=true, got %+v", report.SocketHealth)
	}

	// Human output must print prominent Funnel WARNING to stderr.
	stdout.Reset()
	stderr.Reset()
	if err := runTailscaleCmd([]string{"status", "--socket", sockPath, "--tailscale-bin", fakeTS}, false, &stdout, &stderr); err != nil {
		t.Fatalf("tailscale status human failed: %v", err)
	}
	if !strings.Contains(stderr.String(), "WARNING:") || !strings.Contains(stderr.String(), "Funnel") {
		t.Fatalf("expected Funnel warning on stderr, got: %q", stderr.String())
	}

	// Overly permissive rootless socket parent dir must fail closed.
	wideDir := filepath.Join(base, "wide")
	if err := os.MkdirAll(wideDir, 0o755); err != nil {
		t.Fatalf("MkdirAll wide: %v", err)
	}
	_ = os.Chmod(wideDir, 0o755)
	stdout.Reset()
	stderr.Reset()
	if err := runTailscaleCmd([]string{"status", "--socket", filepath.Join(wideDir, "ts.sock"), "--tailscale-bin", fakeTS, "--json"}, false, &stdout, &stderr); err == nil {
		t.Fatalf("expected 0755 rootless socket dir to fail closed")
	}

	// `hydra tailscale acl` auto-detects Self.DNSName and outputs valid JSON with tag:hydra-worker.
	stdout.Reset()
	stderr.Reset()
	if err := runTailscaleCmd([]string{"acl", "--socket", sockPath, "--tailscale-bin", fakeTS}, false, &stdout, &stderr); err != nil {
		t.Fatalf("tailscale acl failed: %v", err)
	}
	var aclDoc struct {
		TagOwners map[string][]string `json:"tagOwners"`
		ACLs      []struct {
			Src []string `json:"src"`
			Dst []string `json:"dst"`
		} `json:"acls"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &aclDoc); err != nil {
		t.Fatalf("acl JSON invalid: %v\n%s", err, stdout.String())
	}
	if len(aclDoc.ACLs) != 1 || aclDoc.ACLs[0].Dst[0] != "hydra-mac.tail1234.ts.net:443" || aclDoc.ACLs[0].Src[0] != "tag:hydra-worker" {
		t.Fatalf("unexpected ACL doc: %+v", aclDoc)
	}
}

func TestSetupHubFullFlowIdempotencyAndSecurity(t *testing.T) {
	base, err := os.MkdirTemp("/tmp", "hs-hub-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer os.RemoveAll(base)

	tsArgvLog := filepath.Join(base, "ts-argv.log")
	tsEnvLog := filepath.Join(base, "ts-env.log")
	hubArgvLog := filepath.Join(base, "hub-argv.log")
	hubEnvLog := filepath.Join(base, "hub-env.log")
	funnelFlagFile := filepath.Join(base, "funnel-on")
	dbPath := filepath.Join(base, "data", "hub.db")

	fakeTS := filepath.Join(base, "tailscale")
	tsScript := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$*" >> %q
printf 'PW=%%s|VAULT=%%s|TOK=%%s|LPW=%%s|LVAULT=%%s|LTOK=%%s\n' "$HYDRA_PASSWORD" "$HYDRA_VAULT_PASSPHRASE" "$HYDRA_ENROLL_TOKEN" "$ACTRLS_PASSWORD" "$ACTRLS_VAULT_PASSPHRASE" "$ACTRLS_ENROLL_TOKEN" >> %q
case "$*" in
  "status --json")
    printf '%%s\n' '{"BackendState":"Running","MagicDNSSuffix":"tail1234.ts.net","CertDomains":["hydra-mac.tail1234.ts.net"],"CurrentTailnet":{"MagicDNSEnabled":true,"MagicDNSSuffix":"tail1234.ts.net"},"Self":{"ID":"self1","HostName":"hydra-mac","DNSName":"hydra-mac.tail1234.ts.net.","TailscaleIPs":["100.64.0.1"],"OS":"macOS","Online":true}}'
    ;;
  "serve status --json")
    if [ -f %q ]; then
      printf '%%s\n' '{"AllowFunnel":{"hydra-mac.tail1234.ts.net:8443":true}}'
    else
      printf '%%s\n' '{"AllowFunnel":{"hydra-mac.tail1234.ts.net:8443":false},"Web":{"hydra-mac.tail1234.ts.net:8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8080"}}}}}'
    fi
    ;;
  "serve --bg --https=8443 http://127.0.0.1:8080")
    exit 0
    ;;
  *)
    echo "unexpected tailscale args: $*" >&2
    exit 1
    ;;
esac
`, tsArgvLog, tsEnvLog, funnelFlagFile)
	if err := os.WriteFile(fakeTS, []byte(tsScript), 0o700); err != nil {
		t.Fatalf("WriteFile fakeTS: %v", err)
	}

	fakeHub := filepath.Join(base, "hub")
	hubScript := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$*" >> %q
printf 'PW=%%s\nVAULT=%%s\nTOK=%%s\nLTOK=%%s\n' "$HYDRA_PASSWORD" "$HYDRA_VAULT_PASSPHRASE" "$HYDRA_ENROLL_TOKEN" "$ACTRLS_ENROLL_TOKEN" > %q
# Create non-empty db file at $3 (--db <path>)
if [ "$1" = "init" ] && [ "$2" = "--db" ]; then
  printf 'sqlite-dummy' > "$3"
  echo "Hydra Hub initialized successfully."
  echo "Owner Public Key Fingerprint: ed25519:deadbeef01"
  exit 0
fi
exit 1
`, hubArgvLog, hubEnvLog)
	if err := os.WriteFile(fakeHub, []byte(hubScript), 0o700); err != nil {
		t.Fatalf("WriteFile fakeHub: %v", err)
	}

	secretPW := "OwnerPass!123456"
	secretVault := "VaultPass!654321"
	t.Setenv("HYDRA_PASSWORD", secretPW)
	t.Setenv("HYDRA_VAULT_PASSPHRASE", secretVault)
	t.Setenv("HYDRA_ENROLL_TOKEN", "should_not_leak_to_hub_or_ts")
	t.Setenv("ACTRLS_PASSWORD", "legacy_pw_should_be_stripped")
	envMap := map[string]string{
		"HYDRA_PASSWORD":         secretPW,
		"HYDRA_VAULT_PASSPHRASE": secretVault,
	}

	// 1. Non-loopback --addr must fail closed.
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{"--role", "hub", "--addr", "0.0.0.0:8080", "--tailscale-bin", fakeTS, "--hub-bin", fakeHub, "--db", dbPath, "--yes"},
			setupDeps{stdin: strings.NewReader(""), stdout: &out, stderr: &errBuf, getenv: func(k string) string { return envMap[k] }},
		)
		if err == nil || !strings.Contains(err.Error(), "loopback") {
			t.Fatalf("expected non-loopback addr rejected, got err=%v", err)
		}
	}

	// 2. Laptop detected + user declines -> must abort cleanly without touching hub.db.
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{"--role", "hub", "--https-port", "8443", "--tailscale-bin", fakeTS, "--hub-bin", fakeHub, "--db", dbPath},
			setupDeps{
				stdin:        strings.NewReader("n\n"),
				stdout:       &out,
				stderr:       &errBuf,
				getenv:       func(k string) string { return envMap[k] },
				detectLaptop: func(context.Context) (bool, string) { return true, "TestBattery" },
			},
		)
		if err == nil || !strings.Contains(err.Error(), "aborted Hub setup on laptop") {
			t.Fatalf("expected laptop decline abort, got err=%v", err)
		}
		if !strings.Contains(errBuf.String(), "WARNING: Detected battery/laptop") {
			t.Fatalf("expected laptop warning on stderr, got: %q", errBuf.String())
		}
		if _, statErr := os.Stat(dbPath); !os.IsNotExist(statErr) {
			t.Fatalf("hub.db must not be created after abort")
		}
	}

	// 3. Full Hub setup with --yes: initializes DB via env (0 secrets in argv), configures serve (0 funnel), prints terminal QR.
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{
				"--role", "hub",
				"--db", dbPath,
				"--addr", "127.0.0.1:8080",
				"--https-port", "8443",
				"--allowed-tailscale-users", "owner@example.com",
				"--tailscale-bin", fakeTS,
				"--hub-bin", fakeHub,
				"--yes",
			},
			setupDeps{
				stdin:        strings.NewReader(""),
				stdout:       &out,
				stderr:       &errBuf,
				getenv:       func(k string) string { return envMap[k] },
				detectLaptop: func(context.Context) (bool, string) { return true, "TestBattery" },
			},
		)
		if err != nil {
			t.Fatalf("Hub setup failed: %v\nstdout:\n%s\nstderr:\n%s", err, out.String(), errBuf.String())
		}

		hubArgvBytes, err := os.ReadFile(hubArgvLog)
		if err != nil {
			t.Fatalf("ReadFile hubArgvLog: %v", err)
		}
		hubArgv := string(hubArgvBytes)
		if strings.Contains(hubArgv, secretPW) || strings.Contains(hubArgv, secretVault) || strings.Contains(hubArgv, "--password") || strings.Contains(hubArgv, "--vault-passphrase") {
			t.Fatalf("SEC-PR4-1 violation: secret appeared in hub argv: %s", hubArgv)
		}
		if strings.TrimSpace(hubArgv) != "init --db "+dbPath {
			t.Fatalf("unexpected hub argv: %q", hubArgv)
		}

		hubEnvBytes, err := os.ReadFile(hubEnvLog)
		if err != nil {
			t.Fatalf("ReadFile hubEnvLog: %v", err)
		}
		if !strings.Contains(string(hubEnvBytes), "PW="+secretPW) || !strings.Contains(string(hubEnvBytes), "VAULT="+secretVault) {
			t.Fatalf("hub init did not receive expected env secrets: %q", string(hubEnvBytes))
		}
		if !strings.Contains(string(hubEnvBytes), "TOK=\n") || !strings.Contains(string(hubEnvBytes), "LTOK=\n") {
			t.Fatalf("hub init must strip unrelated enroll tokens from env: %q", string(hubEnvBytes))
		}

		tsEnvBytes, err := os.ReadFile(tsEnvLog)
		if err != nil {
			t.Fatalf("ReadFile tsEnvLog: %v", err)
		}
		for _, line := range strings.Split(strings.TrimSpace(string(tsEnvBytes)), "\n") {
			if line != "PW=|VAULT=|TOK=|LPW=|LVAULT=|LTOK=" {
				t.Fatalf("tailscale CLI inherited Hydra secret env during Hub setup: %q", line)
			}
		}

		tsArgvBytes, err := os.ReadFile(tsArgvLog)
		if err != nil {
			t.Fatalf("ReadFile tsArgvLog: %v", err)
		}
		if strings.Contains(string(tsArgvBytes), "funnel") {
			t.Fatalf("tailscale argv must never invoke funnel: %s", string(tsArgvBytes))
		}

		stdoutStr := out.String()
		if !strings.Contains(stdoutStr, "https://hydra-mac.tail1234.ts.net:8443") {
			t.Fatalf("stdout missing Hub HTTPS URL:\n%s", stdoutStr)
		}
		if !strings.Contains(stdoutStr, "█") || !strings.ContainsAny(stdoutStr, "▀▄") {
			t.Fatalf("stdout missing rendered terminal QR code:\n%s", stdoutStr)
		}
		if !strings.Contains(stdoutStr, "--tailscale-serve --secure-cookies=true") {
			t.Fatalf("stdout missing recommended hub serve command:\n%s", stdoutStr)
		}
	}

	// 4. Re-running setup on existing hub.db MUST skip `hub init` (idempotent preservation).
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{"--role", "hub", "--db", dbPath, "--https-port", "8443", "--tailscale-bin", fakeTS, "--hub-bin", fakeHub, "--yes"},
			setupDeps{
				stdin:        strings.NewReader(""),
				stdout:       &out,
				stderr:       &errBuf,
				getenv:       func(string) string { return "" }, // no secrets needed when DB exists!
				detectLaptop: func(context.Context) (bool, string) { return false, "" },
			},
		)
		if err != nil {
			t.Fatalf("Idempotent Hub setup failed: %v", err)
		}
		if !strings.Contains(out.String(), "Existing Hub database found") {
			t.Fatalf("expected existing DB notice, got:\n%s", out.String())
		}
		hubArgvBytes, _ := os.ReadFile(hubArgvLog)
		if lines := strings.Split(strings.TrimSpace(string(hubArgvBytes)), "\n"); len(lines) != 1 {
			t.Fatalf("hub init must only have been invoked once, got %d lines:\n%s", len(lines), string(hubArgvBytes))
		}
	}

	// 5. If Funnel is enabled on the node, Hub setup MUST fail closed.
	if err := os.WriteFile(funnelFlagFile, []byte("1"), 0o600); err != nil {
		t.Fatalf("WriteFile funnelFlagFile: %v", err)
	}
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{"--role", "hub", "--db", dbPath, "--https-port", "8443", "--tailscale-bin", fakeTS, "--hub-bin", fakeHub, "--yes"},
			setupDeps{
				stdin:        strings.NewReader(""),
				stdout:       &out,
				stderr:       &errBuf,
				detectLaptop: func(context.Context) (bool, string) { return false, "" },
			},
		)
		if err == nil || !strings.Contains(err.Error(), "Funnel") {
			t.Fatalf("expected fail-closed Funnel error, got err=%v", err)
		}
	}
}

func TestSetupWorkerRootlessZeroPortOAuthEnrollAndLinger(t *testing.T) {
	base, err := os.MkdirTemp("/tmp", "hs-wrk-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	// Register temp dir removal FIRST so LIFO t.Cleanup kills and reaps fake tailscaled
	// BEFORE base (and daemonPIDFile) is removed.
	t.Cleanup(func() { _ = os.RemoveAll(base) })

	projectDir := filepath.Join(base, "work")
	if err := os.MkdirAll(projectDir, 0o700); err != nil {
		t.Fatalf("MkdirAll projectDir: %v", err)
	}
	configDir := filepath.Join(base, "cfg")
	tsDir := filepath.Join(base, "ts") // let hydra setup create it with 0700!
	sockPath := filepath.Join(tsDir, "ts.sock")
	statePath := filepath.Join(tsDir, "ts.state")

	daemonArgvLog := filepath.Join(base, "tailscaled-argv.log")
	daemonEnvLog := filepath.Join(base, "tailscaled-env.log")
	daemonPIDFile := filepath.Join(base, "tailscaled.pid")
	daemonSentinel := filepath.Join(base, "test.alive")
	if err := os.WriteFile(daemonSentinel, []byte("1"), 0o600); err != nil {
		t.Fatalf("WriteFile daemonSentinel: %v", err)
	}
	testPID := os.Getpid()
	tsArgvLog := filepath.Join(base, "ts-argv.log")
	tsEnvLog := filepath.Join(base, "ts-env.log")
	loggedInFlag := filepath.Join(base, "logged-in")
	enrollArgvLog := filepath.Join(base, "enroll-argv.log")
	enrollStdinLog := filepath.Join(base, "enroll-stdin.log")
	enrollEnvLog := filepath.Join(base, "enroll-env.log")

	// Build a tiny Go helper binary for fake `tailscaled` so it creates a real Unix socket on all platforms.
	// Includes built-in self-destruct watchdogs (sentinel removal, parent test PID exit, and 30s hard cap)
	// so even SIGKILL of `go test` can never leave an orphan process behind.
	fakeDaemonSrc := filepath.Join(base, "fake_tailscaled.go")
	fakeDaemonBin := filepath.Join(base, "tailscaled")
	daemonCode := fmt.Sprintf(`package main
import (
	"fmt"
	"net"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)
func main() {
	_ = os.WriteFile(%q, []byte(strings.Join(os.Args[1:], "\n")+"\n"), 0o600)
	envSnap := fmt.Sprintf("PW=%%s|VAULT=%%s|TOK=%%s|LPW=%%s|LVAULT=%%s|LTOK=%%s",
		os.Getenv("HYDRA_PASSWORD"),
		os.Getenv("HYDRA_VAULT_PASSPHRASE"),
		os.Getenv("HYDRA_ENROLL_TOKEN"),
		os.Getenv("ACTRLS_PASSWORD"),
		os.Getenv("ACTRLS_VAULT_PASSPHRASE"),
		os.Getenv("ACTRLS_ENROLL_TOKEN"),
	)
	_ = os.WriteFile(%q, []byte(envSnap), 0o600)
	_ = os.WriteFile(%q, []byte(fmt.Sprintf("%%d", os.Getpid())), 0o600)
	var sock string
	for _, a := range os.Args[1:] {
		if strings.HasPrefix(a, "--socket=") {
			sock = strings.TrimPrefix(a, "--socket=")
		}
	}
	if sock == "" {
		os.Exit(2)
	}
	_ = os.Remove(sock)
	ln, err := net.Listen("unix", sock)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	defer ln.Close()
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	maxLife := time.NewTimer(30 * time.Second)
	defer maxLife.Stop()
	watch := time.NewTicker(200 * time.Millisecond)
	defer watch.Stop()
	sentinel := %q
	parentTestPID := %d
	for {
		select {
		case <-sig:
			return
		case <-maxLife.C:
			return
		case <-watch.C:
			if _, err := os.Stat(sentinel); os.IsNotExist(err) {
				return
			}
			if parentTestPID > 1 {
				if err := syscall.Kill(parentTestPID, 0); err != nil {
					return
				}
			}
		}
	}
}
`, daemonArgvLog, daemonEnvLog, daemonPIDFile, daemonSentinel, testPID)
	if err := os.WriteFile(fakeDaemonSrc, []byte(daemonCode), 0o600); err != nil {
		t.Fatalf("WriteFile fakeDaemonSrc: %v", err)
	}
	buildCmd := exec.Command("go", "build", "-o", fakeDaemonBin, fakeDaemonSrc)
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build fake tailscaled: %v\n%s", err, string(out))
	}
	// Registered AFTER os.RemoveAll(base) so LIFO cleanup reads daemonPIDFile, stops the
	// process group, escalates to SIGKILL if needed, and confirms exit before base is deleted.
	t.Cleanup(func() {
		_ = os.Remove(daemonSentinel)
		b, err := os.ReadFile(daemonPIDFile)
		if err != nil {
			return
		}
		pid, convErr := strconv.Atoi(strings.TrimSpace(string(b)))
		if convErr != nil || pid <= 1 || pid == os.Getpid() {
			return
		}
		_ = syscall.Kill(-pid, syscall.SIGTERM)
		_ = syscall.Kill(pid, syscall.SIGTERM)
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if err := syscall.Kill(pid, 0); err != nil {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		_ = syscall.Kill(pid, syscall.SIGKILL)
		killDeadline := time.Now().Add(1 * time.Second)
		for time.Now().Before(killDeadline) {
			if err := syscall.Kill(pid, 0); err != nil {
				return
			}
			time.Sleep(25 * time.Millisecond)
		}
	})

	fakeTS := filepath.Join(base, "tailscale")
	tsScript := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$*" >> %q
printf 'PW=%%s|VAULT=%%s|TOK=%%s|LPW=%%s|LVAULT=%%s|LTOK=%%s\n' "$HYDRA_PASSWORD" "$HYDRA_VAULT_PASSPHRASE" "$HYDRA_ENROLL_TOKEN" "$ACTRLS_PASSWORD" "$ACTRLS_VAULT_PASSPHRASE" "$ACTRLS_ENROLL_TOKEN" >> %q
case "$*" in
  *" up")
    echo "To authenticate, visit: https://login.tailscale.com/a/fake-oauth-123"
    touch %q
    exit 0
    ;;
  *" status --json")
    if [ -f %q ]; then
      printf '%%s\n' '{"BackendState":"Running","MagicDNSSuffix":"tail1234.ts.net","CurrentTailnet":{"MagicDNSEnabled":true,"MagicDNSSuffix":"tail1234.ts.net"},"Self":{"ID":"self-w","HostName":"shared-gpu","DNSName":"shared-gpu.tail1234.ts.net.","TailscaleIPs":["100.64.0.9"],"OS":"linux","Online":true},"Peer":{"p1":{"ID":"p1","HostName":"hydra-mac","DNSName":"hydra-mac.tail1234.ts.net.","TailscaleIPs":["100.64.0.1"],"OS":"macOS","Online":true}}}'
    else
      printf '%%s\n' '{"BackendState":"NeedsLogin","Self":{"ID":"self-w","HostName":"shared-gpu","DNSName":"","TailscaleIPs":[],"OS":"linux","Online":false}}'
    fi
    ;;
  *)
    echo "unexpected tailscale args: $*" >&2
    exit 1
    ;;
esac
`, tsArgvLog, tsEnvLog, loggedInFlag, loggedInFlag)
	if err := os.WriteFile(fakeTS, []byte(tsScript), 0o700); err != nil {
		t.Fatalf("WriteFile fakeTS: %v", err)
	}

	fakeAgent := filepath.Join(base, "agent-server")
	agentScript := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$*" > %q
cat > %q
printf 'PW=%%s|VAULT=%%s|TOK=%%s|LPW=%%s|LVAULT=%%s|LTOK=%%s\n' "$HYDRA_PASSWORD" "$HYDRA_VAULT_PASSPHRASE" "$HYDRA_ENROLL_TOKEN" "$ACTRLS_PASSWORD" "$ACTRLS_VAULT_PASSPHRASE" "$ACTRLS_ENROLL_TOKEN" > %q
echo "Enrolled successfully as machine_id=m-shared-1"
`, enrollArgvLog, enrollStdinLog, enrollEnvLog)
	if err := os.WriteFile(fakeAgent, []byte(agentScript), 0o700); err != nil {
		t.Fatalf("WriteFile fakeAgent: %v", err)
	}

	secretToken := "pair_tok_super_secret_987654"
	ownerFP := "ed25519:a1b2c3d4e5f6"
	t.Setenv("HYDRA_PASSWORD", "parent_pw_must_not_leak")
	t.Setenv("HYDRA_VAULT_PASSPHRASE", "parent_vault_must_not_leak")
	t.Setenv("HYDRA_ENROLL_TOKEN", secretToken)
	t.Setenv("ACTRLS_PASSWORD", "legacy_pw")
	t.Setenv("ACTRLS_VAULT_PASSPHRASE", "legacy_vault")
	t.Setenv("ACTRLS_ENROLL_TOKEN", "legacy_tok")

	// 1. Mismatched Owner PubKey Fingerprint confirmation MUST hard-abort before agent-server enroll.
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{
				"--role", "worker",
				"--rootless",
				"--tailscale-bin", fakeTS,
				"--tailscaled-bin", fakeDaemonBin,
				"--tailscale-socket", sockPath,
				"--tailscale-state", statePath,
				"--agent-bin", fakeAgent,
				"--hub", "https://hydra-mac.tail1234.ts.net",
				"--owner-pubkey", ownerFP,
				"--confirm-owner-pubkey", "ed25519:WRONG_FINGERPRINT",
				"--allowed-roots", projectDir,
				"--config-dir", configDir,
			},
			setupDeps{
				stdin:             strings.NewReader(""),
				stdout:            &out,
				stderr:            &errBuf,
				getenv:            func(k string) string { if k == "HYDRA_ENROLL_TOKEN" { return secretToken }; return "" },
				goos:              "linux",
				daemonWaitTimeout: 15 * time.Second,
				daemonPollStep:    50 * time.Millisecond,
			},
		)
		if err == nil || !strings.Contains(err.Error(), "does not match") {
			t.Fatalf("expected fingerprint mismatch hard-abort, got err=%v", err)
		}
		if _, statErr := os.Stat(enrollArgvLog); !os.IsNotExist(statErr) {
			t.Fatalf("agent-server enroll must NOT be called on fingerprint mismatch")
		}
	}

	// Verify 0700 private dir was created and tailscaled launched with ZERO proxy ports!
	dirInfo, err := os.Lstat(tsDir)
	if err != nil || dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("expected %s to have 0700 permissions, got %v (err=%v)", tsDir, dirInfo.Mode().Perm(), err)
	}
	daemonArgvBytes, err := os.ReadFile(daemonArgvLog)
	if err != nil {
		t.Fatalf("ReadFile daemonArgvLog: %v", err)
	}
	daemonArgv := string(daemonArgvBytes)
	if strings.Contains(daemonArgv, "socks5") || strings.Contains(daemonArgv, "outbound-http-proxy") || strings.Contains(daemonArgv, "auth-key") {
		t.Fatalf("SEC-PR4-3 violation: forbidden flag in tailscaled argv:\n%s", daemonArgv)
	}
	if !strings.Contains(daemonArgv, "--tun=userspace-networking") || !strings.Contains(daemonArgv, "--socket="+sockPath) || !strings.Contains(daemonArgv, "--state="+statePath) {
		t.Fatalf("unexpected tailscaled argv:\n%s", daemonArgv)
	}
	daemonEnvBytes, err := os.ReadFile(daemonEnvLog)
	if err != nil {
		t.Fatalf("ReadFile daemonEnvLog: %v", err)
	}
	if string(daemonEnvBytes) != "PW=|VAULT=|TOK=|LPW=|LVAULT=|LTOK=" {
		t.Fatalf("long-lived tailscaled inherited Hydra secret env: %q", string(daemonEnvBytes))
	}

	// 2. Full rootless worker setup with matching fingerprint + Linger=no -> enrolls via stdin pipe, warns about SSH disconnect, outputs tmux & ACL JSON.
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{
				"--role", "worker",
				"--rootless",
				"--tailscale-bin", fakeTS,
				"--tailscaled-bin", fakeDaemonBin,
				"--tailscale-socket", sockPath,
				"--tailscale-state", statePath,
				"--agent-bin", fakeAgent,
				"--hub", "https://hydra-mac.tail1234.ts.net",
				"--owner-pubkey", ownerFP,
				"--confirm-owner-pubkey", ownerFP,
				"--name", "shared-gpu-node",
				"--allowed-roots", projectDir,
				"--config-dir", configDir,
			},
			setupDeps{
				stdin:  strings.NewReader(""),
				stdout: &out,
				stderr: &errBuf,
				getenv: func(k string) string {
					if k == "HYDRA_ENROLL_TOKEN" {
						return secretToken
					}
					return ""
				},
				currentUser: func() string { return "alice" },
				goos:        "linux",
				detectPersistence: func(context.Context, string) persistenceInfo {
					return persistenceInfo{
						Checked:           true,
						SystemdUserActive: true,
						LingerEnabled:     false,
						Detail:            "Linger=no",
					}
				},
			},
		)
		if err != nil {
			t.Fatalf("rootless worker setup failed: %v\nstdout:\n%s\nstderr:\n%s", err, out.String(), errBuf.String())
		}

		// Check tailscale argv never passed --auth-key.
		tsArgvBytes, _ := os.ReadFile(tsArgvLog)
		if strings.Contains(string(tsArgvBytes), "auth-key") {
			t.Fatalf("SEC-PR4-1 violation: --auth-key passed on tailscale argv:\n%s", string(tsArgvBytes))
		}

		// Check agent-server enroll argv has 0 plaintext token, uses --token-file - and --hub-transport tailscale_uds.
		enrollArgvBytes, err := os.ReadFile(enrollArgvLog)
		if err != nil {
			t.Fatalf("ReadFile enrollArgvLog: %v", err)
		}
		enrollArgv := string(enrollArgvBytes)
		if strings.Contains(enrollArgv, secretToken) || strings.Contains(enrollArgv, "--token ") {
			t.Fatalf("SEC-PR4-1 violation: plaintext token appeared in agent-server argv:\n%s", enrollArgv)
		}
		for _, wantFlag := range []string{
			"--hub https://hydra-mac.tail1234.ts.net",
			"--owner-pubkey " + ownerFP,
			"--token-file -",
			"--hub-transport tailscale_uds",
			"--tailscale-socket " + sockPath,
		} {
			if !strings.Contains(enrollArgv, wantFlag) {
				t.Fatalf("enroll argv missing %q:\n%s", wantFlag, enrollArgv)
			}
		}

		// Check pairing token arrived strictly via stdin, and all Hydra secret env vars were stripped from child env.
		enrollStdinBytes, _ := os.ReadFile(enrollStdinLog)
		if strings.TrimSpace(string(enrollStdinBytes)) != secretToken {
			t.Fatalf("expected pairing token on agent-server stdin, got %q", string(enrollStdinBytes))
		}
		enrollEnvBytes, _ := os.ReadFile(enrollEnvLog)
		if strings.TrimSpace(string(enrollEnvBytes)) != "PW=|VAULT=|TOK=|LPW=|LVAULT=|LTOK=" {
			t.Fatalf("expected all Hydra secrets stripped from agent-server child env, got %q", string(enrollEnvBytes))
		}
		tsEnvBytes, _ := os.ReadFile(tsEnvLog)
		for _, line := range strings.Split(strings.TrimSpace(string(tsEnvBytes)), "\n") {
			if line != "PW=|VAULT=|TOK=|LPW=|LVAULT=|LTOK=" {
				t.Fatalf("tailscale CLI inherited Hydra secret env during worker setup: %q", line)
			}
		}

		// Verify read-only peer display, Linger=no warning, tmux fallback (zero proxy ports), loginctl hint, and ACL JSON.
		stdoutStr := out.String()
		stderrStr := errBuf.String()
		if !strings.Contains(stdoutStr, "read-only reference") || !strings.Contains(stdoutStr, "hydra-mac.tail1234.ts.net") {
			t.Fatalf("expected read-only peer listing in stdout:\n%s", stdoutStr)
		}
		if !strings.Contains(stderrStr, "WARNING: Persistent background services are NOT guaranteed") {
			t.Fatalf("AC-4.4 violation: missing Linger=no warning on stderr:\n%s", stderrStr)
		}
		if !strings.Contains(stdoutStr, "tmux new-session -d -s hydra-ts") || !strings.Contains(stdoutStr, "sudo loginctl enable-linger 'alice'") {
			t.Fatalf("AC-4.4 violation: missing tmux fallback or loginctl hint:\n%s", stdoutStr)
		}
		if strings.Contains(stdoutStr, "--socks5-server") || strings.Contains(stdoutStr, "--outbound-http-proxy") {
			t.Fatalf("stdout tmux snippet must never suggest local proxy ports:\n%s", stdoutStr)
		}
		if !strings.Contains(stdoutStr, `"tag:hydra-worker"`) || !strings.Contains(stdoutStr, `"hydra-mac.tail1234.ts.net:443"`) {
			t.Fatalf("stdout missing least-privilege ACL JSON template:\n%s", stdoutStr)
		}
	}

	// 3. Linger=yes + SystemdUserActive=true + --token-file <0600 file>: succeeds with systemd guidance and no SSH-exit warning.
	tokenFile := filepath.Join(base, "enroll.tok")
	if err := os.WriteFile(tokenFile, []byte(secretToken+"\n"), 0o600); err != nil {
		t.Fatalf("WriteFile tokenFile: %v", err)
	}
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{
				"--role", "worker",
				"--rootless",
				"--tailscale-bin", fakeTS,
				"--tailscaled-bin", fakeDaemonBin,
				"--tailscale-socket", sockPath,
				"--tailscale-state", statePath,
				"--agent-bin", fakeAgent,
				"--hub", "https://hydra-mac.tail1234.ts.net",
				"--owner-pubkey", ownerFP,
				"--confirm-owner-pubkey", ownerFP,
				"--token-file", tokenFile,
				"--allowed-roots", projectDir,
				"--config-dir", configDir,
			},
			setupDeps{
				stdin:       strings.NewReader(""),
				stdout:      &out,
				stderr:      &errBuf,
				currentUser: func() string { return "alice" },
				goos:        "linux",
				detectPersistence: func(context.Context, string) persistenceInfo {
					return persistenceInfo{
						Checked:           true,
						SystemdUserActive: true,
						LingerEnabled:     true,
					}
				},
			},
		)
		if err != nil {
			t.Fatalf("worker setup with token-file + Linger=yes failed: %v", err)
		}
		if strings.Contains(errBuf.String(), "WARNING: Persistent background services") {
			t.Fatalf("did not expect Linger warning when Linger=yes, got stderr:\n%s", errBuf.String())
		}
		if !strings.Contains(out.String(), "Linger=yes") {
			t.Fatalf("expected Linger=yes persistence message in stdout:\n%s", out.String())
		}
	}

	// 4. Symlink --token-file must be rejected fail-closed.
	symTok := filepath.Join(base, "sym.tok")
	if err := os.Symlink(tokenFile, symTok); err != nil {
		t.Fatalf("Symlink symTok: %v", err)
	}
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{
				"--role", "worker",
				"--rootless",
				"--tailscale-bin", fakeTS,
				"--tailscaled-bin", fakeDaemonBin,
				"--tailscale-socket", sockPath,
				"--tailscale-state", statePath,
				"--agent-bin", fakeAgent,
				"--hub", "https://hydra-mac.tail1234.ts.net",
				"--owner-pubkey", ownerFP,
				"--confirm-owner-pubkey", ownerFP,
				"--token-file", symTok,
				"--allowed-roots", projectDir,
				"--config-dir", configDir,
			},
			setupDeps{
				stdin:  strings.NewReader(""),
				stdout: &out,
				stderr: &errBuf,
				goos:   "linux",
			},
		)
		if err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected symlink --token-file rejected, got err=%v", err)
		}
	}

	// 5. Pre-existing 0755 rootless socket directory must fail closed.
	wideDir := filepath.Join(base, "wide-ts")
	if err := os.MkdirAll(wideDir, 0o755); err != nil {
		t.Fatalf("MkdirAll wideDir: %v", err)
	}
	_ = os.Chmod(wideDir, 0o755)
	{
		var out, errBuf bytes.Buffer
		err := runSetupCmd(
			[]string{
				"--role", "worker",
				"--rootless",
				"--tailscale-bin", fakeTS,
				"--tailscaled-bin", fakeDaemonBin,
				"--tailscale-socket", filepath.Join(wideDir, "ts.sock"),
				"--tailscale-state", filepath.Join(wideDir, "ts.state"),
				"--agent-bin", fakeAgent,
				"--hub", "https://hydra-mac.tail1234.ts.net",
				"--owner-pubkey", ownerFP,
				"--confirm-owner-pubkey", ownerFP,
				"--token-file", tokenFile,
				"--allowed-roots", projectDir,
				"--config-dir", configDir,
			},
			setupDeps{
				stdin:  strings.NewReader(""),
				stdout: &out,
				stderr: &errBuf,
				goos:   "linux",
			},
		)
		if err == nil || !strings.Contains(err.Error(), "too permissive") {
			t.Fatalf("expected 0755 rootless dir rejected, got err=%v", err)
		}
	}
}

func TestEnsureRootlessDaemonKillsHungProcessOnTimeout(t *testing.T) {
	base, err := os.MkdirTemp("/tmp", "hs-hung-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })

	tsDir := filepath.Join(base, "ts")
	if err := os.MkdirAll(tsDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	_ = os.Chmod(tsDir, 0o700)
	sockPath := filepath.Join(tsDir, "never.sock")
	statePath := filepath.Join(tsDir, "never.state")
	hungPIDFile := filepath.Join(base, "hung.pid")
	hungDaemon := filepath.Join(base, "hung-tailscaled")
	script := fmt.Sprintf("#!/bin/sh\necho $$ > %q\nexec sleep 15\n", hungPIDFile)
	if err := os.WriteFile(hungDaemon, []byte(script), 0o700); err != nil {
		t.Fatalf("WriteFile hungDaemon: %v", err)
	}
	t.Cleanup(func() {
		b, err := os.ReadFile(hungPIDFile)
		if err != nil {
			return
		}
		pid, convErr := strconv.Atoi(strings.TrimSpace(string(b)))
		if convErr != nil || pid <= 1 || pid == os.Getpid() {
			return
		}
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		_ = syscall.Kill(pid, syscall.SIGKILL)
	})

	fakeTS := filepath.Join(base, "tailscale")
	if err := os.WriteFile(fakeTS, []byte("#!/bin/sh\nexit 1\n"), 0o700); err != nil {
		t.Fatalf("WriteFile fakeTS: %v", err)
	}

	var out, errBuf bytes.Buffer
	err = runSetupCmd(
		[]string{
			"--role", "worker",
			"--rootless",
			"--tailscale-bin", fakeTS,
			"--tailscaled-bin", hungDaemon,
			"--tailscale-socket", sockPath,
			"--tailscale-state", statePath,
		},
		setupDeps{
			stdin:             strings.NewReader(""),
			stdout:            &out,
			stderr:            &errBuf,
			daemonWaitTimeout: 600 * time.Millisecond,
			daemonPollStep:    50 * time.Millisecond,
		},
	)
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("expected timeout error for hung tailscaled, got err=%v", err)
	}

	outStr := out.String()
	idx := strings.Index(outStr, "(pid=")
	if idx < 0 {
		t.Fatalf("expected started pid in stdout, got %q", outStr)
	}
	rest := outStr[idx+len("(pid="):]
	comma := strings.IndexByte(rest, ',')
	if comma < 0 {
		t.Fatalf("malformed pid output: %q", outStr)
	}
	pid, err := strconv.Atoi(rest[:comma])
	if err != nil || pid <= 0 {
		t.Fatalf("invalid hung daemon pid %q", rest[:comma])
	}
	// Hung daemon must have been killed and reaped on timeout.
	if killErr := syscall.Kill(pid, 0); killErr == nil {
		_ = syscall.Kill(pid, syscall.SIGKILL)
		t.Fatalf("expected hung tailscaled pid %d to be killed on timeout, but it is still alive", pid)
	}
}
