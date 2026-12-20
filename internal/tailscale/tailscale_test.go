package tailscale

import (
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func makeShortTempDir(t *testing.T) string {
	t.Helper()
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
