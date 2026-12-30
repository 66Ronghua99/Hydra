package tailscale

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func makeShortTempDir(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("Unix UDS / POSIX sh stub test")
	}
	dir, err := os.MkdirTemp("/tmp", "hts-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func TestValidationRejectsInjectionAndControlChars(t *testing.T) {
	for _, bad := range []string{"", "   ", "-flag", "--socket=/tmp/x", "foo\nbar", "foo\rbar", "foo\x00bar"} {
		if err := ValidateArg("arg", bad); err == nil {
			t.Fatalf("ValidateArg(%q) expected error", bad)
		}
	}
	for _, badHost := range []string{"", "-evil.ts.net", "evil.ts.net;id", "foo bar", "*.ts.net", "bad_host.ts.net", "fe80::1%eth0"} {
		if err := ValidateHost(badHost); err == nil {
			t.Fatalf("ValidateHost(%q) expected error", badHost)
		}
	}
	for _, goodHost := range []string{"hydra-mac.tail1234.ts.net", "hydra-mac.tail1234.ts.net.", "100.64.0.10", "fd7a:115c:a1e0::1"} {
		if err := ValidateHost(goodHost); err != nil {
			t.Fatalf("ValidateHost(%q) unexpected error: %v", goodHost, err)
		}
	}
	for _, badPort := range []string{"", "0", "-443", "65536", "443\n", "abc"} {
		if _, err := ValidatePortString(badPort); err == nil {
			t.Fatalf("ValidatePortString(%q) expected error", badPort)
		}
	}
	if p, err := ValidatePortString("8443"); err != nil || p != 8443 {
		t.Fatalf("ValidatePortString(8443) = (%d, %v)", p, err)
	}
	if err := ValidateSocketPath("relative/tailscaled.sock"); err == nil {
		t.Fatalf("expected relative socket path to be rejected")
	}
}

func TestValidatePrivateSocketPathFailClosed(t *testing.T) {
	base := makeShortTempDir(t)

	// 1. Valid 0700 dir + real Unix socket.
	privDir := filepath.Join(base, "ts")
	if err := os.Mkdir(privDir, 0o700); err != nil {
		t.Fatalf("Mkdir: %v", err)
	}
	sockPath := filepath.Join(privDir, "ts.sock")
	if err := ValidatePrivateSocketPath(sockPath, false); err != nil {
		t.Fatalf("expected valid pre-create socket path, got: %v", err)
	}
	if err := ValidatePrivateSocketPath(sockPath, true); err == nil {
		t.Fatalf("expected missing socket to fail when requireSocketExists=true")
	}

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("net.Listen unix: %v", err)
	}
	defer ln.Close()
	if err := os.Chmod(sockPath, 0o600); err != nil {
		t.Fatalf("Chmod socket: %v", err)
	}
	if err := ValidatePrivateSocketPath(sockPath, true); err != nil {
		t.Fatalf("expected valid 0700 dir + unix socket, got: %v", err)
	}

	// 2. Permissive parent dir (0755 / 0750 / 0770) must fail closed.
	for _, mode := range []os.FileMode{0o755, 0o750, 0o770, 0o701} {
		if err := os.Chmod(privDir, mode); err != nil {
			t.Fatalf("Chmod %#o: %v", mode, err)
		}
		if err := ValidatePrivateSocketPath(sockPath, true); err == nil {
			t.Fatalf("expected dir mode %#o to fail closed", mode)
		}
	}
	_ = os.Chmod(privDir, 0o700)

	// 3. Regular file instead of socket must fail.
	regFile := filepath.Join(privDir, "not-a-sock")
	if err := os.WriteFile(regFile, []byte("x"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if err := ValidatePrivateSocketPath(regFile, true); err == nil {
		t.Fatalf("expected regular file to fail socket check")
	}

	// 4. Symlink socket must fail.
	symSock := filepath.Join(privDir, "sym.sock")
	if err := os.Symlink(sockPath, symSock); err != nil {
		t.Fatalf("Symlink socket: %v", err)
	}
	if err := ValidatePrivateSocketPath(symSock, true); err == nil {
		t.Fatalf("expected symlink socket to fail closed")
	}

	// 5. Symlink parent dir must fail.
	symDir := filepath.Join(base, "symdir")
	if err := os.Symlink(privDir, symDir); err != nil {
		t.Fatalf("Symlink dir: %v", err)
	}
	if err := ValidatePrivateSocketPath(filepath.Join(symDir, "ts.sock"), true); err == nil {
		t.Fatalf("expected symlink parent dir to fail closed")
	}
}

func TestClientStatusServeAndACLWithStub(t *testing.T) {
	base := makeShortTempDir(t)
	privDir := filepath.Join(base, "ts")
	if err := os.Mkdir(privDir, 0o700); err != nil {
		t.Fatalf("Mkdir: %v", err)
	}
	sockPath := filepath.Join(privDir, "ts.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("net.Listen unix: %v", err)
	}
	defer ln.Close()

	auditLog := filepath.Join(base, "argv.log")
	stubBin := filepath.Join(base, "fake-tailscale.sh")
	script := `#!/bin/sh
echo "$@" >> "` + auditLog + `"
for arg in "$@"; do
  case "$arg" in
    --socket=*) shift ;;
    *) break ;;
  esac
done
if [ "$1" = "status" ] && [ "$2" = "--json" ]; then
  cat <<'JSON'
{
  "BackendState": "Running",
  "MagicDNSSuffix": "tail1234.ts.net.",
  "CertDomains": ["hydra-mac.tail1234.ts.net"],
  "CurrentTailnet": {"MagicDNSEnabled": true, "MagicDNSSuffix": "tail1234.ts.net"},
  "Self": {
    "ID": "self-1",
    "HostName": "hydra-mac",
    "DNSName": "hydra-mac.tail1234.ts.net.",
    "TailscaleIPs": ["100.64.0.1"],
    "OS": "macos",
    "Online": true
  },
  "Peer": {
    "k2": {"ID": "p2", "HostName": "zeta", "DNSName": "zeta.tail1234.ts.net.", "TailscaleIPs": ["100.64.0.3"], "OS": "linux", "Online": true, "Tags": ["tag:hydra-worker"]},
    "k1": {"ID": "p1", "HostName": "alpha", "DNSName": "alpha.tail1234.ts.net.", "TailscaleIPs": ["100.64.0.2"], "OS": "linux", "Online": false}
  }
}
JSON
  exit 0
fi
if [ "$1" = "serve" ] && [ "$2" = "status" ] && [ "$3" = "--json" ]; then
  cat <<'JSON'
{
  "AllowFunnel": {"hydra-mac.tail1234.ts.net:443": true},
  "Web": {
    "hydra-mac.tail1234.ts.net:443": {
      "Handlers": {"/": {"Proxy": "http://127.0.0.1:8080"}}
    }
  }
}
JSON
  exit 0
fi
if [ "$1" = "serve" ]; then
  exit 0
fi
exit 1
`
	if err := os.WriteFile(stubBin, []byte(script), 0o700); err != nil {
		t.Fatalf("WriteFile stub: %v", err)
	}

	c := &Client{Bin: stubBin, SocketPath: sockPath}
	ctx := context.Background()

	st, err := c.Status(ctx)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if !st.Running || !st.LoggedIn || !st.MagicDNSEnabled || !st.HTTPSEnabled {
		t.Fatalf("unexpected status flags: %+v", st)
	}
	if st.Self == nil || st.Self.DNSName != "hydra-mac.tail1234.ts.net" {
		t.Fatalf("unexpected Self: %+v", st.Self)
	}
	if len(st.Peers) != 2 || st.Peers[0].HostName != "alpha" || st.Peers[1].HostName != "zeta" {
		t.Fatalf("expected deterministically sorted peers, got %+v", st.Peers)
	}

	ss, err := c.ServeStatus(ctx)
	if err != nil {
		t.Fatalf("ServeStatus: %v", err)
	}
	if !ss.FunnelEnabled || ss.WebTargets["hydra-mac.tail1234.ts.net:443/"] != "http://127.0.0.1:8080" {
		t.Fatalf("unexpected ServeStatus: %+v", ss)
	}

	// ServeHTTPS must accept loopback target and reject non-loopback target.
	if err := c.ServeHTTPS(ctx, 443, "http://127.0.0.1:8080"); err != nil {
		t.Fatalf("ServeHTTPS loopback: %v", err)
	}
	if err := c.ServeHTTPS(ctx, 443, "http://192.168.1.10:8080"); err == nil {
		t.Fatalf("ServeHTTPS expected rejection for non-loopback target")
	}
	if err := c.ServeReset(ctx); err != nil {
		t.Fatalf("ServeReset: %v", err)
	}

	rawArgv, err := os.ReadFile(auditLog)
	if err != nil {
		t.Fatalf("ReadFile argv log: %v", err)
	}
	argvText := string(rawArgv)
	if strings.Contains(argvText, "funnel") {
		t.Fatalf("ServeHTTPS must never invoke funnel: %s", argvText)
	}
	if !strings.Contains(argvText, "--socket="+sockPath+" serve --bg --https=443 http://127.0.0.1:8080") {
		t.Fatalf("unexpected serve invocation in argv log:\n%s", argvText)
	}

	// GenerateSharedWorkerACL must produce valid JSON locked to hubHost:port.
	aclJSON, err := GenerateSharedWorkerACL("hydra-mac.tail1234.ts.net", 443, "")
	if err != nil {
		t.Fatalf("GenerateSharedWorkerACL: %v", err)
	}
	var parsed struct {
		TagOwners map[string][]string `json:"tagOwners"`
		ACLs      []struct {
			Action string   `json:"action"`
			Proto  string   `json:"proto"`
			Src    []string `json:"src"`
			Dst    []string `json:"dst"`
		} `json:"acls"`
	}
	if err := json.Unmarshal([]byte(aclJSON), &parsed); err != nil {
		t.Fatalf("ACL output is not valid JSON: %v\n%s", err, aclJSON)
	}
	if len(parsed.TagOwners[DefaultSharedWorkerTag]) == 0 || len(parsed.ACLs) != 1 || parsed.ACLs[0].Dst[0] != "hydra-mac.tail1234.ts.net:443" {
		t.Fatalf("unexpected ACL content: %+v", parsed)
	}
	if _, err := GenerateSharedWorkerACL("*.ts.net", 443, ""); err == nil {
		t.Fatalf("expected wildcard hubHost rejected in ACL generator")
	}
	if _, err := GenerateSharedWorkerACL("hydra-mac.tail1234.ts.net", 443, "invalid-tag"); err == nil {
		t.Fatalf("expected invalid worker tag rejected in ACL generator")
	}
}

func TestEnsurePrivateDirAndBuildRootlessDaemonArgs(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("rootless Unix tailscaled daemon test is Unix-only")
	}
	base, err := os.MkdirTemp("/tmp", "hts-priv-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer os.RemoveAll(base)

	privDir := filepath.Join(base, "ts")
	if err := EnsurePrivateDir(privDir); err != nil {
		t.Fatalf("EnsurePrivateDir create: %v", err)
	}
	info, err := os.Lstat(privDir)
	if err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("expected 0700 private dir, got %v (err=%v)", info.Mode().Perm(), err)
	}

	sockPath := filepath.Join(privDir, "tailscaled.sock")
	statePath := filepath.Join(privDir, "tailscaled.state")
	args, err := BuildRootlessDaemonArgs(sockPath, statePath)
	if err != nil {
		t.Fatalf("BuildRootlessDaemonArgs: %v", err)
	}
	want := []string{
		"--tun=userspace-networking",
		"--socket=" + sockPath,
		"--state=" + statePath,
	}
	if len(args) != len(want) {
		t.Fatalf("args = %v, want %v", args, want)
	}
	for i := range want {
		if args[i] != want[i] {
			t.Fatalf("arg[%d] = %q, want %q", i, args[i], want[i])
		}
	}
	joined := strings.Join(args, " ")
	if strings.Contains(joined, "socks5") || strings.Contains(joined, "outbound-http-proxy") {
		t.Fatalf("BuildRootlessDaemonArgs must never contain proxy flags: %s", joined)
	}

	// Overly permissive existing dir must fail closed.
	wideDir := filepath.Join(base, "wide")
	if err := os.MkdirAll(wideDir, 0o755); err != nil {
		t.Fatalf("MkdirAll wide: %v", err)
	}
	_ = os.Chmod(wideDir, 0o755)
	if err := EnsurePrivateDir(wideDir); err == nil {
		t.Fatalf("EnsurePrivateDir expected failure for 0755 dir")
	}

	// Symlink dir must fail closed.
	linkDir := filepath.Join(base, "link")
	if err := os.Symlink(privDir, linkDir); err != nil {
		t.Fatalf("Symlink: %v", err)
	}
	if err := EnsurePrivateDir(linkDir); err == nil {
		t.Fatalf("EnsurePrivateDir expected failure for symlink dir")
	}

	// Overly permissive existing state file must fail closed.
	if err := os.WriteFile(statePath, []byte("{}"), 0o644); err != nil {
		t.Fatalf("WriteFile state: %v", err)
	}
	_ = os.Chmod(statePath, 0o644)
	if _, err := BuildRootlessDaemonArgs(sockPath, statePath); err == nil {
		t.Fatalf("BuildRootlessDaemonArgs expected failure for 0644 state file")
	}
}

func TestSanitizedSubprocessEnvAndTailscaleClientStripsSecrets(t *testing.T) {
	t.Setenv("HYDRA_PASSWORD", "pw-secret")
	t.Setenv("HYDRA_VAULT_PASSPHRASE", "vault-secret")
	t.Setenv("HYDRA_ENROLL_TOKEN", "tok-secret")
	t.Setenv("ACTRLS_PASSWORD", "legacy-pw")
	t.Setenv("ACTRLS_VAULT_PASSPHRASE", "legacy-vault")
	t.Setenv("ACTRLS_ENROLL_TOKEN", "legacy-tok")
	t.Setenv("HYDRA_SAFE_TEST_VAR", "keep-me")

	sanitized := SanitizedSubprocessEnv(os.Environ())
	joined := "\n" + strings.Join(sanitized, "\n") + "\n"
	for _, forbidden := range []string{
		"HYDRA_PASSWORD=",
		"HYDRA_VAULT_PASSPHRASE=",
		"HYDRA_ENROLL_TOKEN=",
		"ACTRLS_PASSWORD=",
		"ACTRLS_VAULT_PASSPHRASE=",
		"ACTRLS_ENROLL_TOKEN=",
	} {
		if strings.Contains(joined, "\n"+forbidden) {
			t.Fatalf("SanitizedSubprocessEnv leaked %s", forbidden)
		}
	}
	if !strings.Contains(joined, "\nHYDRA_SAFE_TEST_VAR=keep-me\n") {
		t.Fatalf("SanitizedSubprocessEnv unexpectedly stripped non-secret env var")
	}

	tsEnv := tailscaleSubprocessEnv([]string{"HYDRA_PASSWORD=secret", "TAILSCALE_BE_CLI=0", "FOO=bar"})
	tsJoined := "\n" + strings.Join(tsEnv, "\n") + "\n"
	if strings.Contains(tsJoined, "HYDRA_PASSWORD=") || strings.Contains(tsJoined, "TAILSCALE_BE_CLI=0") {
		t.Fatalf("tailscaleSubprocessEnv failed to strip secret or stale TAILSCALE_BE_CLI: %v", tsEnv)
	}
	if !strings.Contains(tsJoined, "\nTAILSCALE_BE_CLI=1\n") {
		t.Fatalf("tailscaleSubprocessEnv missing TAILSCALE_BE_CLI=1: %v", tsEnv)
	}
	if runtime.GOOS == "windows" {
		return
	}

	base, err := os.MkdirTemp("/tmp", "hts-env-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer os.RemoveAll(base)

	envAudit := filepath.Join(base, "env.log")
	stubBin := filepath.Join(base, "tailscale")
	stub := fmt.Sprintf(`#!/bin/sh
printf '%%s|BECLI=%%s|PW=%%s|VAULT=%%s|TOK=%%s|LPW=%%s|LVAULT=%%s|LTOK=%%s\n' "$*" "$TAILSCALE_BE_CLI" "$HYDRA_PASSWORD" "$HYDRA_VAULT_PASSPHRASE" "$HYDRA_ENROLL_TOKEN" "$ACTRLS_PASSWORD" "$ACTRLS_VAULT_PASSPHRASE" "$ACTRLS_ENROLL_TOKEN" >> %q
case "$1" in
  status)
    printf '%%s\n' '{"BackendState":"Running","Self":{"HostName":"h","DNSName":"h.ts.net.","Online":true}}'
    ;;
  up)
    echo "ok"
    ;;
esac
`, envAudit)
	if err := os.WriteFile(stubBin, []byte(stub), 0o700); err != nil {
		t.Fatalf("WriteFile stub: %v", err)
	}

	c := &Client{Bin: stubBin}
	ctx := context.Background()
	if _, err := c.Status(ctx); err != nil {
		t.Fatalf("Status: %v", err)
	}
	if err := c.LoginInteractive(ctx, nil, nil); err != nil {
		t.Fatalf("LoginInteractive: %v", err)
	}
	raw, err := os.ReadFile(envAudit)
	if err != nil {
		t.Fatalf("ReadFile envAudit: %v", err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if !strings.HasSuffix(line, "|BECLI=1|PW=|VAULT=|TOK=|LPW=|LVAULT=|LTOK=") {
			t.Fatalf("tailscale child missing TAILSCALE_BE_CLI=1 or inherited secret env: %s", line)
		}
	}
}
