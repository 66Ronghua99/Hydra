package version_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func repoRootDir(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("Getwd: %v", err)
	}
	return filepath.Clean(filepath.Join(wd, "..", ".."))
}

type tarEntrySpec struct {
	Name     string
	Body     []byte
	Mode     int64
	Typeflag byte
	Linkname string
}

func buildTarGz(t *testing.T, entries []tarEntrySpec) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		tf := e.Typeflag
		if tf == 0 {
			tf = tar.TypeReg
		}
		mode := e.Mode
		if mode == 0 {
			mode = 0o755
		}
		hdr := &tar.Header{
			Name:     e.Name,
			Mode:     mode,
			Size:     int64(len(e.Body)),
			Typeflag: tf,
			Linkname: e.Linkname,
		}
		if tf == tar.TypeSymlink || tf == tar.TypeDir {
			hdr.Size = 0
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("tar WriteHeader %s: %v", e.Name, err)
		}
		if tf == tar.TypeReg && len(e.Body) > 0 {
			if _, err := tw.Write(e.Body); err != nil {
				t.Fatalf("tar Write %s: %v", e.Name, err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar Close: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("gzip Close: %v", err)
	}
	sum := sha256.Sum256(buf.Bytes())
	return buf.Bytes(), hex.EncodeToString(sum[:])
}

func TestInstallAndUninstallScriptsSyntaxAndGuardrails(t *testing.T) {
	root := repoRootDir(t)
	installSh := filepath.Join(root, "scripts", "install.sh")
	uninstallSh := filepath.Join(root, "scripts", "uninstall.sh")

	// 1. bash -n syntax check
	if out, err := exec.Command("bash", "-n", installSh, uninstallSh).CombinedOutput(); err != nil {
		t.Fatalf("bash -n failed: %v\n%s", err, string(out))
	}

	// 2. --role hub --rootless must fail closed deterministically.
	cmd := exec.Command("bash", installSh, "--role", "hub", "--rootless", "--no-start")
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected --role hub --rootless to fail closed, output:\n%s", string(out))
	}
	if !strings.Contains(string(out), "refusing to install Central Hub with --rootless") {
		t.Fatalf("unexpected error for --role hub --rootless:\n%s", string(out))
	}

	// 3. Non-HTTPS --mirror must fail closed.
	cmd = exec.Command("bash", installSh, "--role", "worker", "--mirror", "http://mirror.example.com", "--no-start")
	if out, err := cmd.CombinedOutput(); err == nil || !strings.Contains(string(out), "https://") {
		t.Fatalf("expected http:// mirror rejected, err=%v out=%s", err, string(out))
	}
}

func TestInstallScriptSupplyChainVerificationAndRejections(t *testing.T) {
	root := repoRootDir(t)
	installSh := filepath.Join(root, "scripts", "install.sh")

	goodBin := []byte("#!/bin/sh\necho ok\n")
	agentTar, agentSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "agent-server", Body: goodBin},
		{Name: "hydra", Body: goodBin},
	})
	badPathTar, badPathSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "../escape", Body: goodBin},
		{Name: "agent-server", Body: goodBin},
		{Name: "hydra", Body: goodBin},
	})
	symlinkTar, symlinkSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "agent-server", Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd"},
		{Name: "hydra", Body: goodBin},
	})

	var mode atomic.Value
	mode.Store("bad_sha")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		curMode, _ := mode.Load().(string)
		switch r.URL.Path {
		case "/checksums.txt":
			switch curMode {
			case "bad_sha":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", strings.Repeat("0", 64))
			case "traversal":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", badPathSHA)
			case "symlink_tar":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", symlinkSHA)
			case "valid":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", agentSHA)
			}
		case "/hydra-agent-linux-amd64.tar.gz":
			switch curMode {
			case "traversal":
				_, _ = w.Write(badPathTar)
			case "symlink_tar":
				_, _ = w.Write(symlinkTar)
			default:
				_, _ = w.Write(agentTar)
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	runCase := func(testMode string, setupFn func(home, binDir string)) (string, error) {
		mode.Store(testMode)
		tmp := t.TempDir()
		home := filepath.Join(tmp, "home")
		binDir := filepath.Join(home, ".local", "bin")
		if err := os.MkdirAll(binDir, 0o700); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if setupFn != nil {
			setupFn(home, binDir)
		}
		cmd := exec.Command(
			"bash", installSh,
			"--role", "worker",
			"--bin-dir", binDir,
			"--config-dir", filepath.Join(home, ".hydra"),
			"--no-start",
		)
		cmd.Env = append(os.Environ(),
			"HOME="+home,
			"HYDRA_INSTALL_OS=Linux",
			"HYDRA_INSTALL_ARCH=x86_64",
			"HYDRA_INSTALL_RELEASE_BASE_URL="+srv.URL,
		)
		out, err := cmd.CombinedOutput()
		return string(out), err
	}

	// 1. SHA-256 mismatch must fail closed.
	if out, err := runCase("bad_sha", nil); err == nil || !strings.Contains(out, "SHA-256 checksum mismatch") {
		t.Fatalf("expected SHA-256 mismatch error, err=%v out=%s", err, out)
	}

	// 2. Tarball with '..' traversal must fail closed.
	if out, err := runCase("traversal", nil); err == nil || !strings.Contains(out, "unsafe path") {
		t.Fatalf("expected traversal rejection, err=%v out=%s", err, out)
	}

	// 3. Tarball with symlink entry must fail closed.
	if out, err := runCase("symlink_tar", nil); err == nil || !strings.Contains(out, "symlink") {
		t.Fatalf("expected symlink tar rejection, err=%v out=%s", err, out)
	}

	// 4. Existing symlink target in BIN_DIR must fail closed.
	if out, err := runCase("valid", func(home, binDir string) {
		victim := filepath.Join(home, "victim")
		_ = os.WriteFile(victim, []byte("keep"), 0o600)
		_ = os.Symlink(victim, filepath.Join(binDir, "agent-server"))
	}); err == nil || !strings.Contains(out, "refusing to overwrite symlink") {
		t.Fatalf("expected symlink target rejection, err=%v out=%s", err, out)
	}
}

func TestInstallHubWorkerRootlessAndSafeUninstallEndToEnd(t *testing.T) {
	root := repoRootDir(t)
	installSh := filepath.Join(root, "scripts", "install.sh")
	uninstallSh := filepath.Join(root, "scripts", "uninstall.sh")

	tmp := t.TempDir()
	argvAuditLog := filepath.Join(tmp, "argv.log")

	fakeHubBin := []byte("#!/bin/sh\necho hub-stub\n")
	fakeAgentBin := []byte(fmt.Sprintf("#!/bin/sh\nprintf 'agent-server %%s\\n' \"$*\" >> %q\nexit 0\n", argvAuditLog))
	fakeHydraBin := []byte(fmt.Sprintf(`#!/bin/sh
printf 'hydra %%s\n' "$*" >> %q
case "$*" in
  *"--role hub"*)
    echo "Hydra Hub Tailscale setup complete."
    echo "Hub HTTPS URL (scan on phone over Tailscale): https://hydra-mac.tail1234.ts.net"
    ;;
  *"--role worker"*)
    echo "Hydra Worker enrollment complete."
    ;;
esac
exit 0
`, argvAuditLog))
	fakeTSBin := []byte("#!/bin/sh\necho ts-stub\n")
	fakeTSDBin := []byte("#!/bin/sh\necho tsd-stub\n")

	// Build tarballs for darwin/arm64 (Hub & Worker) and linux/amd64 (Rootless Worker).
	hubDarwinTar, hubDarwinSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "hub", Body: fakeHubBin},
	})
	agentDarwinTar, agentDarwinSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "agent-server", Body: fakeAgentBin},
		{Name: "hydra", Body: fakeHydraBin},
	})
	agentLinuxTar, agentLinuxSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "agent-server", Body: fakeAgentBin},
		{Name: "hydra", Body: fakeHydraBin},
	})
	tsTarName := "tailscale_1.80.0_amd64.tgz"
	tsLinuxTar, tsLinuxSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "tailscale_1.80.0_amd64/", Typeflag: tar.TypeDir, Mode: 0o755},
		{Name: "tailscale_1.80.0_amd64/tailscale", Body: fakeTSBin},
		{Name: "tailscale_1.80.0_amd64/tailscaled", Body: fakeTSDBin},
	})

	var corruptTailscaleSHA atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/checksums.txt":
			fmt.Fprintf(w, "%s  hydra-hub-darwin-arm64.tar.gz\n", hubDarwinSHA)
			fmt.Fprintf(w, "%s  hydra-agent-darwin-arm64.tar.gz\n", agentDarwinSHA)
			fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", agentLinuxSHA)
		case "/releases/hydra-hub-darwin-arm64.tar.gz":
			_, _ = w.Write(hubDarwinTar)
		case "/releases/hydra-agent-darwin-arm64.tar.gz":
			_, _ = w.Write(agentDarwinTar)
		case "/releases/hydra-agent-linux-amd64.tar.gz":
			_, _ = w.Write(agentLinuxTar)
		case "/ts/":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"Tarballs": map[string]string{
					"amd64": tsTarName,
				},
			})
		case "/ts/" + tsTarName + ".sha256":
			if corruptTailscaleSHA.Load() {
				fmt.Fprintln(w, strings.Repeat("f", 64))
			} else {
				fmt.Fprintln(w, tsLinuxSHA)
			}
		case "/ts/" + tsTarName:
			_, _ = w.Write(tsLinuxTar)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// --- Scenario A: macOS Hub install (no --with-worker) ---
	{
		home := filepath.Join(tmp, "hub-home")
		binDir := filepath.Join(home, ".local", "bin")
		shims := filepath.Join(tmp, "hub-shims")
		_ = os.MkdirAll(shims, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "tailscale"), fakeTSBin, 0o700)

		cmd := exec.Command(
			"bash", installSh,
			"--role", "hub",
			"--bin-dir", binDir,
			"--config-dir", filepath.Join(home, ".hydra"),
			"--allowed-tailscale-users", "owner@example.com",
			"--yes",
			"--no-start",
		)
		cmd.Env = append(os.Environ(),
			"HOME="+home,
			"PATH="+shims+":"+os.Getenv("PATH"),
			"HYDRA_INSTALL_OS=Darwin",
			"HYDRA_INSTALL_ARCH=arm64",
			"HYDRA_INSTALL_RELEASE_BASE_URL="+srv.URL+"/releases",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("Hub install failed: %v\n%s", err, string(out))
		}

		// Hub role without --with-worker installs hub + hydra, NOT agent-server.
		if _, err := os.Stat(filepath.Join(binDir, "hub")); err != nil {
			t.Fatalf("expected hub installed: %v", err)
		}
		if _, err := os.Stat(filepath.Join(binDir, "hydra")); err != nil {
			t.Fatalf("expected hydra installed: %v", err)
		}
		if _, err := os.Stat(filepath.Join(binDir, "agent-server")); !os.IsNotExist(err) {
			t.Fatalf("hub-only install must not install agent-server")
		}
		// Local uninstall.sh persisted at ~/.hydra/uninstall.sh (0700).
		uInfo, err := os.Lstat(filepath.Join(home, ".hydra", "uninstall.sh"))
		if err != nil || uInfo.Mode().Perm() != 0o700 {
			t.Fatalf("expected ~/.hydra/uninstall.sh with 0700 perms, got %v (err=%v)", uInfo, err)
		}
		// LaunchAgent plist generated with --tailscale-serve and zero --allow-funnel.
		plistBytes, err := os.ReadFile(filepath.Join(home, "Library", "LaunchAgents", "com.hydra.hub.plist"))
		if err != nil {
			t.Fatalf("ReadFile hub plist: %v", err)
		}
		plist := string(plistBytes)
		if !strings.Contains(plist, "<string>--tailscale-serve</string>") ||
			!strings.Contains(plist, "<string>--secure-cookies=true</string>") ||
			!strings.Contains(plist, "<string>owner@example.com</string>") ||
			strings.Contains(plist, "allow-funnel") {
			t.Fatalf("unexpected Hub plist content:\n%s", plist)
		}
	}

	// --- Scenario B: Rootless Linux Worker Tailscale SHA-256 mismatch must fail closed ---
	{
		corruptTailscaleSHA.Store(true)
		home := filepath.Join(tmp, "rootless-bad-ts")
		binDir := filepath.Join(home, ".local", "bin")
		cmd := exec.Command(
			"bash", installSh,
			"--role", "worker",
			"--rootless",
			"--bin-dir", binDir,
			"--config-dir", filepath.Join(home, ".hydra"),
			"--no-start",
		)
		cmd.Env = []string{
			"HOME=" + home,
			"PATH=/usr/bin:/bin",
			"HYDRA_INSTALL_OS=Linux",
			"HYDRA_INSTALL_ARCH=x86_64",
			"HYDRA_INSTALL_RELEASE_BASE_URL=" + srv.URL + "/releases",
			"HYDRA_INSTALL_TAILSCALE_BASE_URL=" + srv.URL + "/ts",
		}
		out, err := cmd.CombinedOutput()
		corruptTailscaleSHA.Store(false)
		if err == nil || !strings.Contains(string(out), "SHA-256 checksum mismatch") {
			t.Fatalf("expected Tailscale SHA-256 mismatch failure, err=%v out=%s", err, string(out))
		}
	}

	// --- Scenario C: Rootless Linux Worker full flow + systemd linger + safe uninstall & symlink-safe --purge ---
	{
		home := filepath.Join(tmp, "rootless-home")
		binDir := filepath.Join(home, ".local", "bin")
		cfgDir := filepath.Join(home, ".hydra")
		shims := filepath.Join(tmp, "linux-shims")
		_ = os.MkdirAll(shims, 0o700)
		// Fake systemctl + loginctl reporting Linger=yes.
		_ = os.WriteFile(filepath.Join(shims, "systemctl"), []byte("#!/bin/sh\necho running\nexit 0\n"), 0o700)
		_ = os.WriteFile(filepath.Join(shims, "loginctl"), []byte("#!/bin/sh\necho Linger=yes\nexit 0\n"), 0o700)

		cmd := exec.Command(
			"bash", installSh,
			"--role", "worker",
			"--rootless",
			"--bin-dir", binDir,
			"--config-dir", cfgDir,
			"--hub", "https://hydra-mac.tail1234.ts.net",
			"--owner-pubkey", "ed25519:abcd1234",
			"--confirm-owner-pubkey", "ed25519:abcd1234",
			"--no-start",
		)
		cmd.Env = []string{
			"HOME=" + home,
			"USER=alice",
			"PATH=" + shims + ":/usr/bin:/bin",
			"HYDRA_INSTALL_OS=Linux",
			"HYDRA_INSTALL_ARCH=x86_64",
			"HYDRA_INSTALL_RELEASE_BASE_URL=" + srv.URL + "/releases",
			"HYDRA_INSTALL_TAILSCALE_BASE_URL=" + srv.URL + "/ts",
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("Rootless Linux install failed: %v\n%s", err, string(out))
		}

		// Verify tailscale + tailscaled + agent-server + hydra installed, hub NOT installed.
		for _, name := range []string{"tailscale", "tailscaled", "agent-server", "hydra"} {
			if _, err := os.Stat(filepath.Join(binDir, name)); err != nil {
				t.Fatalf("expected %s installed: %v", name, err)
			}
		}
		if _, err := os.Stat(filepath.Join(binDir, "hub")); !os.IsNotExist(err) {
			t.Fatalf("worker install must not install hub")
		}
		// Verify ~/.hydra/ts has 0700 perms and hydra-tailscaled.service has ZERO proxy flags.
		tsDirInfo, err := os.Lstat(filepath.Join(cfgDir, "ts"))
		if err != nil || tsDirInfo.Mode().Perm() != 0o700 {
			t.Fatalf("expected 0700 ~/.hydra/ts, got %v (err=%v)", tsDirInfo, err)
		}
		tsdUnit, err := os.ReadFile(filepath.Join(home, ".config", "systemd", "user", "hydra-tailscaled.service"))
		if err != nil {
			t.Fatalf("ReadFile hydra-tailscaled.service: %v", err)
		}
		if !strings.Contains(string(tsdUnit), "--tun=userspace-networking") ||
			strings.Contains(string(tsdUnit), "socks5") ||
			strings.Contains(string(tsdUnit), "outbound-http-proxy") {
			t.Fatalf("unexpected hydra-tailscaled.service content:\n%s", string(tsdUnit))
		}

		// Check argv audit log has zero secrets or proxy flags.
		argvBytes, _ := os.ReadFile(argvAuditLog)
		argvStr := string(argvBytes)
		if strings.Contains(argvStr, "--socks5-server") || strings.Contains(argvStr, "--auth-key") || strings.Contains(argvStr, "--token ") {
			t.Fatalf("forbidden flag in recorded argv:\n%s", argvStr)
		}

		// Seed fake ~/.hydra data, legacy ~/.actrl, and an external code repo linked via symlink inside ~/.hydra!
		_ = os.WriteFile(filepath.Join(cfgDir, "config.yaml"), []byte("hub_url: https://hydra-mac.tail1234.ts.net\n"), 0o600)
		legacyDir := filepath.Join(home, ".actrl")
		_ = os.MkdirAll(legacyDir, 0o700)
		_ = os.WriteFile(filepath.Join(legacyDir, "keep.txt"), []byte("legacy"), 0o600)
		externalRepo := filepath.Join(home, "my-real-code")
		_ = os.MkdirAll(externalRepo, 0o700)
		importantFile := filepath.Join(externalRepo, "important.go")
		_ = os.WriteFile(importantFile, []byte("package main\n"), 0o600)
		_ = os.MkdirAll(filepath.Join(cfgDir, "worktrees"), 0o700)
		_ = os.Symlink(externalRepo, filepath.Join(cfgDir, "worktrees", "linked-repo"))

		// 1. Default safe uninstall: removes binaries & units, PRESERVES ~/.hydra, ~/.actrl, and managed tailscale (without --remove-tailscale).
		uCmd := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", cfgDir)
		uCmd.Env = []string{"HOME=" + home, "PATH=" + shims + ":/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
		if out, err := uCmd.CombinedOutput(); err != nil {
			t.Fatalf("default uninstall failed: %v\n%s", err, string(out))
		}
		if _, err := os.Stat(filepath.Join(binDir, "agent-server")); !os.IsNotExist(err) {
			t.Fatalf("expected agent-server removed")
		}
		if _, err := os.Stat(filepath.Join(binDir, "tailscaled")); err != nil {
			t.Fatalf("expected tailscaled preserved without --remove-tailscale")
		}
		if _, err := os.Stat(filepath.Join(cfgDir, "config.yaml")); err != nil {
			t.Fatalf("expected ~/.hydra preserved on default uninstall")
		}
		if _, err := os.Stat(filepath.Join(legacyDir, "keep.txt")); err != nil {
			t.Fatalf("uninstall must never touch ~/.actrl")
		}

		// 2. Non-interactive --purge without --yes MUST fail closed.
		pFail := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", cfgDir, "--purge")
		pFail.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
		if out, err := pFail.CombinedOutput(); err == nil {
			t.Fatalf("expected non-interactive --purge without --yes to fail closed, out=%s", string(out))
		}

		// 2b. --purge with '..' traversal in --config-dir MUST fail closed.
		pTrav := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", home+"/../escape", "--purge", "--yes")
		pTrav.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
		if out, err := pTrav.CombinedOutput(); err == nil || !strings.Contains(string(out), "unsafe") {
			t.Fatalf("expected '..' traversal in --config-dir rejected, err=%v out=%s", err, string(out))
		}

		// 3. --purge --yes --remove-tailscale: removes ~/.hydra & managed tailscale, NEVER follows symlink into externalRepo!
		pCmd := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", cfgDir, "--remove-tailscale", "--purge", "--yes")
		pCmd.Env = []string{"HOME=" + home, "PATH=" + shims + ":/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
		if out, err := pCmd.CombinedOutput(); err != nil {
			t.Fatalf("purge uninstall failed: %v\n%s", err, string(out))
		}
		if _, err := os.Stat(cfgDir); !os.IsNotExist(err) {
			t.Fatalf("expected ~/.hydra purged")
		}
		if _, err := os.Stat(filepath.Join(binDir, "tailscaled")); !os.IsNotExist(err) {
			t.Fatalf("expected Hydra-managed tailscaled removed with --remove-tailscale")
		}
		// CRITICAL: External code repo referenced by symlink inside ~/.hydra MUST remain 100% intact!
		gotImportant, err := os.ReadFile(importantFile)
		if err != nil || string(gotImportant) != "package main\n" {
			t.Fatalf("CRITICAL: symlink target external repo was damaged during --purge: err=%v content=%q", err, string(gotImportant))
		}
		if _, err := os.Stat(filepath.Join(legacyDir, "keep.txt")); err != nil {
			t.Fatalf("purge must never touch ~/.actrl")
		}
	}
}
