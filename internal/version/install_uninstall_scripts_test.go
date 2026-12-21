package version_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net"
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
			"HYDRA_INSTALL_ASSUME_LINGER=1",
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

func TestUninstallPathCanonicalizationAndMustFixGuardrails(t *testing.T) {
	root := repoRootDir(t)
	uninstallSh := filepath.Join(root, "scripts", "uninstall.sh")

	tmp := t.TempDir()
	home := filepath.Join(tmp, "home")
	outside := filepath.Join(tmp, "outside")
	outsideSub := filepath.Join(outside, "sub")
	outsideFile := filepath.Join(outsideSub, "precious.txt")
	homeFile := filepath.Join(home, "home-precious.txt")
	binDir := filepath.Join(home, ".local", "bin")
	if err := os.MkdirAll(outsideSub, 0o700); err != nil {
		t.Fatalf("MkdirAll outsideSub: %v", err)
	}
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatalf("MkdirAll binDir: %v", err)
	}
	if err := os.WriteFile(outsideFile, []byte("keep-outside"), 0o600); err != nil {
		t.Fatalf("WriteFile outsideFile: %v", err)
	}
	if err := os.WriteFile(homeFile, []byte("keep-home"), 0o600); err != nil {
		t.Fatalf("WriteFile homeFile: %v", err)
	}
	symToOutside := filepath.Join(home, "link-out")
	if err := os.Symlink(outside, symToOutside); err != nil {
		t.Fatalf("Symlink: %v", err)
	}

	// 1. ${HOME}///, ${HOME}/., and ${HOME}/link-out/sub must ALL be rejected by --purge --yes.
	for _, badCfg := range []string{
		home + "///",
		home + "/.",
		filepath.Join(symToOutside, "sub"),
	} {
		cmd := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", badCfg, "--purge", "--yes")
		cmd.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
		if out, err := cmd.CombinedOutput(); err == nil {
			t.Fatalf("expected --purge --yes with %q to fail closed, out=%s", badCfg, string(out))
		}
	}
	if _, err := os.Stat(homeFile); err != nil {
		t.Fatalf("homeFile must remain intact: %v", err)
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("outsideFile must remain intact: %v", err)
	}

	// 2. --remove-tailscale with /usr/bin/// or symlinked bin-dir outside HOME must never touch targets.
	cfgDir := filepath.Join(home, ".hydra")
	_ = os.MkdirAll(cfgDir, 0o700)
	_ = os.WriteFile(filepath.Join(cfgDir, ".managed-tailscale"), []byte("bin_dir="+binDir+"\n"), 0o600)
	_ = os.WriteFile(filepath.Join(outside, "tailscale"), []byte("keep"), 0o700)

	cmdSys := exec.Command("bash", uninstallSh, "--bin-dir", "/usr/bin///", "--config-dir", cfgDir, "--remove-tailscale")
	cmdSys.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
	outSys, err := cmdSys.CombinedOutput()
	if err != nil {
		t.Fatalf("expected --remove-tailscale with /usr/bin/// to skip safely, err=%v out=%s", err, string(outSys))
	}
	if !strings.Contains(string(outSys), "Skipping --remove-tailscale") {
		t.Fatalf("expected skip notice for /usr/bin///, got:\n%s", string(outSys))
	}

	cmdSymBin := exec.Command("bash", uninstallSh, "--bin-dir", symToOutside, "--config-dir", cfgDir, "--remove-tailscale")
	cmdSymBin.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
	if out, err := cmdSymBin.CombinedOutput(); err != nil || !strings.Contains(string(out), "Skipping --remove-tailscale") {
		t.Fatalf("expected skip notice for symlinked bin-dir, err=%v out=%s", err, string(out))
	}
	if _, err := os.Stat(filepath.Join(outside, "tailscale")); err != nil {
		t.Fatalf("outside/tailscale must remain untouched: %v", err)
	}
}

func TestInstallZeroCloneUninstallChecksumTarEdgeCasesHubFallbackAndTmuxEnv(t *testing.T) {
	root := repoRootDir(t)
	installSh := filepath.Join(root, "scripts", "install.sh")

	goodBin := []byte("#!/bin/sh\necho ok\n")
	agentTar, agentSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "agent-server", Body: goodBin},
		{Name: "hydra", Body: goodBin},
	})
	dirTravTar, dirTravSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "../../evil/", Typeflag: tar.TypeDir, Mode: 0o755},
		{Name: "agent-server", Body: goodBin},
		{Name: "hydra", Body: goodBin},
	})
	dashTar, dashSHA := buildTarGz(t, []tarEntrySpec{
		{Name: "-evil", Body: goodBin},
		{Name: "agent-server", Body: goodBin},
		{Name: "hydra", Body: goodBin},
	})
	uninstallBody := []byte("#!/usr/bin/env bash\necho verified-uninstaller\n")
	uSum := sha256.Sum256(uninstallBody)
	uninstallSHA := hex.EncodeToString(uSum[:])

	var mode atomic.Value
	mode.Store("valid_with_uninstall")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur, _ := mode.Load().(string)
		switch r.URL.Path {
		case "/checksums.txt":
			switch cur {
			case "dir_trav":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", dirTravSHA)
			case "dash_entry":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", dashSHA)
			case "valid_with_uninstall":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", agentSHA)
				fmt.Fprintf(w, "%s  uninstall.sh\n", uninstallSHA)
			case "tampered_uninstall":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", agentSHA)
				fmt.Fprintf(w, "%s  uninstall.sh\n", strings.Repeat("a", 64))
			case "missing_uninstall":
				fmt.Fprintf(w, "%s  hydra-agent-linux-amd64.tar.gz\n", agentSHA)
			}
		case "/hydra-agent-linux-amd64.tar.gz":
			switch cur {
			case "dir_trav":
				_, _ = w.Write(dirTravTar)
			case "dash_entry":
				_, _ = w.Write(dashTar)
			default:
				_, _ = w.Write(agentTar)
			}
		case "/uninstall.sh":
			_, _ = w.Write(uninstallBody)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	runZeroCloneWorker := func(testMode string) (string, string, error) {
		mode.Store(testMode)
		tmp := t.TempDir()
		home := filepath.Join(tmp, "home")
		binDir := filepath.Join(home, ".local", "bin")
		cfgDir := filepath.Join(home, ".hydra")
		shims := filepath.Join(tmp, "shims")
		_ = os.MkdirAll(shims, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "tailscale"), goodBin, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "systemctl"), []byte("#!/bin/sh\nexit 0\n"), 0o700)

		cmd := exec.Command("bash", installSh, "--role", "worker", "--bin-dir", binDir, "--config-dir", cfgDir, "--no-start")
		cmd.Env = []string{
			"HOME=" + home,
			"PATH=" + shims + ":/usr/bin:/bin",
			"HYDRA_INSTALL_OS=Linux",
			"HYDRA_INSTALL_ARCH=x86_64",
			"HYDRA_INSTALL_RELEASE_BASE_URL=" + srv.URL,
			"HYDRA_INSTALL_SIMULATE_ZERO_CLONE=1",
		}
		out, err := cmd.CombinedOutput()
		return cfgDir, string(out), err
	}

	// 1. Directory traversal '../../evil/' and leading '-' entries must fail closed.
	if _, out, err := runZeroCloneWorker("dir_trav"); err == nil || !strings.Contains(out, "unsafe path") {
		t.Fatalf("expected ../../evil/ dir traversal rejected, err=%v out=%s", err, out)
	}
	if _, out, err := runZeroCloneWorker("dash_entry"); err == nil || !strings.Contains(out, "unsafe path") {
		t.Fatalf("expected leading '-' tar member rejected, err=%v out=%s", err, out)
	}

	// 2. Zero-clone uninstall.sh verified via checksums.txt -> installed as 0700.
	cfgValid, outValid, errValid := runZeroCloneWorker("valid_with_uninstall")
	if errValid != nil {
		t.Fatalf("expected verified zero-clone install to succeed: %v\n%s", errValid, outValid)
	}
	uInfo, err := os.Lstat(filepath.Join(cfgValid, "uninstall.sh"))
	if err != nil || uInfo.Mode().Perm() != 0o700 {
		t.Fatalf("expected verified uninstall.sh with 0700 perms, got %v (err=%v)", uInfo, err)
	}

	// 3. Zero-clone tampered uninstall.sh SHA-256 -> hard fail, never written.
	cfgTampered, outTampered, errTampered := runZeroCloneWorker("tampered_uninstall")
	if errTampered == nil || !strings.Contains(outTampered, "SHA-256 checksum mismatch") {
		t.Fatalf("expected tampered uninstall.sh rejected, err=%v out=%s", errTampered, outTampered)
	}
	if _, statErr := os.Stat(filepath.Join(cfgTampered, "uninstall.sh")); !os.IsNotExist(statErr) {
		t.Fatalf("tampered uninstall.sh must never be written to disk")
	}

	// 4. Zero-clone missing uninstall.sh in checksums.txt -> fail-closed skip, never downloads raw script.
	cfgMissing, outMissing, errMissing := runZeroCloneWorker("missing_uninstall")
	if errMissing != nil {
		t.Fatalf("expected missing uninstall.sh to skip cleanly: %v\n%s", errMissing, outMissing)
	}
	if _, statErr := os.Stat(filepath.Join(cfgMissing, "uninstall.sh")); !os.IsNotExist(statErr) {
		t.Fatalf("must not write unverified uninstall.sh when absent from checksums.txt")
	}

	// 5. Hub HUB_PUBLIC_URL fallback to `hydra tailscale status --json`, and fail-closed when still unavailable.
	for _, tc := range []struct {
		name       string
		statusJSON string
		wantErr    bool
		wantURL    string
	}{
		{
			name:       "fallback_from_tailscale_status_json",
			statusJSON: `{"self":{"dns_name":"fallback-hub.tail9999.ts.net"}}`,
			wantErr:    false,
			wantURL:    "https://fallback-hub.tail9999.ts.net",
		},
		{
			name:       "fail_closed_no_localhost_fallback",
			statusJSON: `{"self":{"dns_name":""}}`,
			wantErr:    true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hubBin := []byte("#!/bin/sh\necho ok\n")
			hydraStub := []byte(fmt.Sprintf(`#!/bin/sh
if [ "$1" = "setup" ]; then
  echo "setup done without explicit URL line"
  exit 0
fi
if [ "$1" = "tailscale" ] && [ "$2" = "status" ]; then
  printf '%%s\n' %q
  exit 0
fi
exit 0
`, tc.statusJSON))
			hTar, hSHA := buildTarGz(t, []tarEntrySpec{{Name: "hub", Body: hubBin}})
			aTar, aSHA := buildTarGz(t, []tarEntrySpec{
				{Name: "agent-server", Body: hubBin},
				{Name: "hydra", Body: hydraStub},
			})
			hubSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/checksums.txt":
					fmt.Fprintf(w, "%s  hydra-hub-darwin-arm64.tar.gz\n%s  hydra-agent-darwin-arm64.tar.gz\n", hSHA, aSHA)
				case "/hydra-hub-darwin-arm64.tar.gz":
					_, _ = w.Write(hTar)
				case "/hydra-agent-darwin-arm64.tar.gz":
					_, _ = w.Write(aTar)
				default:
					http.NotFound(w, r)
				}
			}))
			defer hubSrv.Close()

			tmp := t.TempDir()
			home := filepath.Join(tmp, "home")
			binDir := filepath.Join(home, ".local", "bin")
			shims := filepath.Join(tmp, "shims")
			_ = os.MkdirAll(shims, 0o700)
			_ = os.WriteFile(filepath.Join(shims, "tailscale"), hubBin, 0o700)

			cmd := exec.Command("bash", installSh, "--role", "hub", "--bin-dir", binDir, "--config-dir", filepath.Join(home, ".hydra"), "--no-start")
			cmd.Env = []string{
				"HOME=" + home,
				"PATH=" + shims + ":/usr/bin:/bin",
				"HYDRA_INSTALL_OS=Darwin",
				"HYDRA_INSTALL_ARCH=arm64",
				"HYDRA_INSTALL_RELEASE_BASE_URL=" + hubSrv.URL,
			}
			out, err := cmd.CombinedOutput()
			if tc.wantErr {
				if err == nil || !strings.Contains(string(out), "refusing to fall back to https://localhost") {
					t.Fatalf("expected fail-closed HUB_PUBLIC_URL error, err=%v out=%s", err, string(out))
				}
				return
			}
			if err != nil {
				t.Fatalf("expected fallback Hub install to succeed: %v\n%s", err, string(out))
			}
			plist, readErr := os.ReadFile(filepath.Join(home, "Library", "LaunchAgents", "com.hydra.hub.plist"))
			if readErr != nil || !strings.Contains(string(plist), "<string>"+tc.wantURL+"</string>") {
				t.Fatalf("expected plist to contain %q, err=%v plist:\n%s", tc.wantURL, readErr, string(plist))
			}
		})
	}

	// 6. --start-tmux must strip HYDRA_ENROLL_TOKEN / HYDRA_PASSWORD / HYDRA_VAULT_PASSPHRASE before launching tmux.
	{
		tmp := t.TempDir()
		home := filepath.Join(tmp, "home")
		binDir := filepath.Join(home, ".local", "bin")
		cfgDir := filepath.Join(home, ".hydra")
		shims := filepath.Join(tmp, "shims")
		tmuxEnvLog := filepath.Join(tmp, "tmux-env.log")
		tmuxTmp := filepath.Join(home, "tmux-tmp")
		_ = os.MkdirAll(shims, 0o700)
		_ = os.MkdirAll(binDir, 0o700)
		_ = os.MkdirAll(tmuxTmp, 0o700)
		_ = os.WriteFile(filepath.Join(binDir, "tailscale"), goodBin, 0o700)
		_ = os.WriteFile(filepath.Join(binDir, "tailscaled"), goodBin, 0o700)
		fakeTmux := fmt.Sprintf(`#!/bin/sh
if [ "$1" = "has-session" ]; then
  exit 1
fi
printf 'TOK=%%s|PW=%%s|VAULT=%%s|ARGS=%%s\n' "$HYDRA_ENROLL_TOKEN" "$HYDRA_PASSWORD" "$HYDRA_VAULT_PASSPHRASE" "$*" >> %q
exit 0
`, tmuxEnvLog)
		_ = os.WriteFile(filepath.Join(shims, "tmux"), []byte(fakeTmux), 0o700)

		mode.Store("missing_uninstall")
		cmd := exec.Command("bash", installSh, "--role", "worker", "--rootless", "--bin-dir", binDir, "--config-dir", cfgDir, "--start-tmux")
		cmd.Env = []string{
			"HOME=" + home,
			"TMUX_TMPDIR=" + tmuxTmp,
			"PATH=" + shims + ":/usr/bin:/bin",
			"HYDRA_INSTALL_OS=Linux",
			"HYDRA_INSTALL_ARCH=x86_64",
			"HYDRA_INSTALL_RELEASE_BASE_URL=" + srv.URL,
			"HYDRA_ENROLL_TOKEN=super_secret_tok",
			"HYDRA_PASSWORD=super_secret_pw",
			"HYDRA_VAULT_PASSPHRASE=super_secret_vault",
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("--start-tmux install failed: %v\n%s", err, string(out))
		}
		rawLog, err := os.ReadFile(tmuxEnvLog)
		if err != nil {
			t.Fatalf("ReadFile tmuxEnvLog: %v", err)
		}
		lines := strings.Split(strings.TrimSpace(string(rawLog)), "\n")
		if len(lines) != 2 {
			t.Fatalf("expected 2 tmux new-session calls (hydra-ts & hydra-agent), got %d:\n%s", len(lines), string(rawLog))
		}
		for _, line := range lines {
			if !strings.HasPrefix(line, "TOK=|PW=|VAULT=|") {
				t.Fatalf("secret env leaked into tmux session: %s", line)
			}
		}
	}
}

func TestUninstallSandboxedHomeSkipsLiveServiceControl(t *testing.T) {
	root := repoRootDir(t)
	uninstallSh := filepath.Join(root, "scripts", "uninstall.sh")

	// 1. Darwin sandboxed HOME: must skip /bin/launchctl bootout and still remove sandbox plist & binaries.
	{
		tmp := t.TempDir()
		home := filepath.Join(tmp, "darwin-home")
		binDir := filepath.Join(home, ".local", "bin")
		cfgDir := filepath.Join(home, ".hydra")
		agentsDir := filepath.Join(home, "Library", "LaunchAgents")
		_ = os.MkdirAll(binDir, 0o700)
		_ = os.MkdirAll(cfgDir, 0o700)
		_ = os.MkdirAll(agentsDir, 0o700)
		_ = os.WriteFile(filepath.Join(binDir, "hub"), []byte("#!/bin/sh\n"), 0o755)
		_ = os.WriteFile(filepath.Join(agentsDir, "com.hydra.hub.plist"), []byte("<plist/>"), 0o644)
		_ = os.WriteFile(filepath.Join(cfgDir, "hub.db"), []byte("keep"), 0o600)

		cmd := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", cfgDir)
		cmd.Env = []string{"HOME=" + home, "PATH=/usr/bin:/bin", "HYDRA_INSTALL_OS=Darwin"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Darwin sandboxed uninstall failed: %v\n%s", err, string(out))
		}
		if !strings.Contains(string(out), "Skipping macOS launchctl bootout") {
			t.Fatalf("expected sandboxed Darwin uninstall to skip launchctl bootout, got:\n%s", string(out))
		}
		if !strings.Contains(string(out), "Skipping tmux session stop") {
			t.Fatalf("expected sandboxed Darwin uninstall to skip tmux session stop, got:\n%s", string(out))
		}
		if _, err := os.Stat(filepath.Join(agentsDir, "com.hydra.hub.plist")); !os.IsNotExist(err) {
			t.Fatalf("expected sandbox plist removed")
		}
		if _, err := os.Stat(filepath.Join(binDir, "hub")); !os.IsNotExist(err) {
			t.Fatalf("expected sandbox hub binary removed")
		}
		if _, err := os.Stat(filepath.Join(cfgDir, "hub.db")); err != nil {
			t.Fatalf("expected sandbox hub.db preserved without --purge")
		}
	}

	// 2. Linux sandboxed HOME (and explicit HYDRA_NO_SERVICE_CTL=1 even with TMUX_TMPDIR):
	//    must NOT invoke systemctl --user or tmux against real UID session.
	for _, tc := range []struct {
		name  string
		extra []string
	}{
		{name: "temp_home_without_tmux_tmpdir"},
		{name: "explicit_hydra_no_service_ctl_blocks_scoped_tmux", extra: []string{"HYDRA_NO_SERVICE_CTL=1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tmp := t.TempDir()
			home := filepath.Join(tmp, "linux-home")
			binDir := filepath.Join(home, ".local", "bin")
			cfgDir := filepath.Join(home, ".hydra")
			unitDir := filepath.Join(home, ".config", "systemd", "user")
			tmuxTmp := filepath.Join(home, "tmux-tmp")
			shims := filepath.Join(tmp, "shims")
			marker := filepath.Join(tmp, "live-service-touched")
			_ = os.MkdirAll(binDir, 0o700)
			_ = os.MkdirAll(cfgDir, 0o700)
			_ = os.MkdirAll(unitDir, 0o700)
			_ = os.MkdirAll(tmuxTmp, 0o700)
			_ = os.MkdirAll(shims, 0o700)
			_ = os.WriteFile(filepath.Join(binDir, "agent-server"), []byte("#!/bin/sh\n"), 0o755)
			_ = os.WriteFile(filepath.Join(unitDir, "hydra-agent.service"), []byte("[Unit]\n"), 0o644)
			sentinel := []byte("#!/bin/sh\necho touched >> " + marker + "\nexit 0\n")
			_ = os.WriteFile(filepath.Join(shims, "systemctl"), sentinel, 0o700)
			_ = os.WriteFile(filepath.Join(shims, "tmux"), sentinel, 0o700)

			cmd := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", cfgDir)
			env := []string{"HOME=" + home, "PATH=" + shims + ":/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
			if len(tc.extra) > 0 {
				env = append(env, "TMUX_TMPDIR="+tmuxTmp)
				env = append(env, tc.extra...)
			}
			cmd.Env = env
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("Linux sandboxed uninstall failed: %v\n%s", err, string(out))
			}
			if !strings.Contains(string(out), "Skipping systemd --user service stop") {
				t.Fatalf("expected sandboxed Linux uninstall to skip systemctl, got:\n%s", string(out))
			}
			if !strings.Contains(string(out), "Skipping tmux session stop") {
				t.Fatalf("expected sandboxed Linux uninstall to skip tmux, got:\n%s", string(out))
			}
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Fatalf("sandboxed uninstall must not invoke live systemctl or tmux")
			}
			if _, err := os.Stat(filepath.Join(unitDir, "hydra-agent.service")); !os.IsNotExist(err) {
				t.Fatalf("expected sandbox systemd unit removed")
			}
			if _, err := os.Stat(filepath.Join(binDir, "agent-server")); !os.IsNotExist(err) {
				t.Fatalf("expected sandbox agent-server binary removed")
			}
		})
	}

	// 3. Sandboxed install.sh WITHOUT --no-start (Darwin + Linux + Linux rootless --start-tmux):
	//    must print skip message and NEVER invoke launchctl, systemctl --user, or global tmux.
	installSh := filepath.Join(root, "scripts", "install.sh")
	fakeAgentBin := []byte("#!/bin/sh\nexit 0\n")
	fakeHydraBin := []byte("#!/bin/sh\nif [ \"$1\" = \"setup\" ] && [ \"$3\" = \"hub\" ]; then\n  echo '  Hub HTTPS URL: https://sandbox-hub.tailnet.ts.net'\nfi\nexit 0\n")
	hubTar, hubSum := buildTarGz(t, []tarEntrySpec{{Name: "hub", Mode: 0o755, Body: fakeAgentBin}})
	agentTar, agentSum := buildTarGz(t, []tarEntrySpec{
		{Name: "agent-server", Mode: 0o755, Body: fakeAgentBin},
		{Name: "hydra", Mode: 0o755, Body: fakeHydraBin},
	})
	sumText := fmt.Sprintf("%s  hydra-hub-darwin-arm64.tar.gz\n%s  hydra-agent-darwin-arm64.tar.gz\n%s  hydra-hub-linux-amd64.tar.gz\n%s  hydra-agent-linux-amd64.tar.gz\n",
		hubSum, agentSum, hubSum, agentSum)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch filepath.Base(r.URL.Path) {
		case "checksums.txt":
			_, _ = w.Write([]byte(sumText))
		case "hydra-hub-darwin-arm64.tar.gz", "hydra-hub-linux-amd64.tar.gz":
			_, _ = w.Write(hubTar)
		case "hydra-agent-darwin-arm64.tar.gz", "hydra-agent-linux-amd64.tar.gz":
			_, _ = w.Write(agentTar)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 3a. Darwin install.sh --role hub WITHOUT --no-start
	{
		tmp := t.TempDir()
		home := filepath.Join(tmp, "darwin-install")
		binDir := filepath.Join(home, ".local", "bin")
		cfgDir := filepath.Join(home, ".hydra")
		shims := filepath.Join(tmp, "shims")
		_ = os.MkdirAll(shims, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "tailscale"), fakeAgentBin, 0o700)

		cmd := exec.Command("bash", installSh, "--role", "hub", "--bin-dir", binDir, "--config-dir", cfgDir, "--yes")
		cmd.Env = []string{
			"HOME=" + home,
			"PATH=" + shims + ":/usr/bin:/bin",
			"HYDRA_INSTALL_OS=Darwin",
			"HYDRA_INSTALL_ARCH=arm64",
			"HYDRA_INSTALL_RELEASE_BASE_URL=" + srv.URL,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Darwin sandboxed install without --no-start failed: %v\n%s", err, string(out))
		}
		if !strings.Contains(string(out), "Skipping macOS launchctl service start") {
			t.Fatalf("expected Darwin sandboxed install to skip launchctl, got:\n%s", string(out))
		}
	}

	// 3b. Linux install.sh --role worker --rootless --start-tmux WITHOUT --no-start and WITHOUT TMUX_TMPDIR
	{
		tmp := t.TempDir()
		home := filepath.Join(tmp, "linux-install")
		binDir := filepath.Join(home, ".local", "bin")
		cfgDir := filepath.Join(home, ".hydra")
		shims := filepath.Join(tmp, "shims")
		marker := filepath.Join(tmp, "live-service-touched")
		_ = os.MkdirAll(shims, 0o700)
		_ = os.MkdirAll(binDir, 0o700)
		_ = os.WriteFile(filepath.Join(binDir, "tailscale"), fakeAgentBin, 0o700)
		_ = os.WriteFile(filepath.Join(binDir, "tailscaled"), fakeAgentBin, 0o700)
		sentinel := []byte("#!/bin/sh\necho touched >> " + marker + "\nexit 0\n")
		_ = os.WriteFile(filepath.Join(shims, "systemctl"), sentinel, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "tmux"), sentinel, 0o700)

		cmd := exec.Command("bash", installSh, "--role", "worker", "--rootless", "--bin-dir", binDir, "--config-dir", cfgDir, "--start-tmux")
		cmd.Env = []string{
			"HOME=" + home,
			"PATH=" + shims + ":/usr/bin:/bin",
			"HYDRA_INSTALL_OS=Linux",
			"HYDRA_INSTALL_ARCH=x86_64",
			"HYDRA_INSTALL_RELEASE_BASE_URL=" + srv.URL,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Linux sandboxed rootless install without --no-start failed: %v\n%s", err, string(out))
		}
		if !strings.Contains(string(out), "Skipping tmux session start") {
			t.Fatalf("expected Linux sandboxed rootless install to skip global tmux, got:\n%s", string(out))
		}
		if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("sandboxed Linux install must not invoke live systemctl or global tmux")
		}
	}

	// 3c. Linux install.sh --role worker (standard) WITHOUT --no-start: must skip systemctl --user
	{
		tmp := t.TempDir()
		home := filepath.Join(tmp, "linux-std-install")
		binDir := filepath.Join(home, ".local", "bin")
		cfgDir := filepath.Join(home, ".hydra")
		shims := filepath.Join(tmp, "shims")
		marker := filepath.Join(tmp, "live-service-touched")
		_ = os.MkdirAll(shims, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "tailscale"), fakeAgentBin, 0o700)
		sentinel := []byte("#!/bin/sh\necho touched >> " + marker + "\nexit 0\n")
		_ = os.WriteFile(filepath.Join(shims, "systemctl"), sentinel, 0o700)

		cmd := exec.Command("bash", installSh, "--role", "worker", "--bin-dir", binDir, "--config-dir", cfgDir)
		cmd.Env = []string{
			"HOME=" + home,
			"PATH=" + shims + ":/usr/bin:/bin",
			"HYDRA_INSTALL_OS=Linux",
			"HYDRA_INSTALL_ARCH=x86_64",
			"HYDRA_INSTALL_RELEASE_BASE_URL=" + srv.URL,
		}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("Linux sandboxed standard worker install without --no-start failed: %v\n%s", err, string(out))
		}
		if !strings.Contains(string(out), "Skipping systemd --user service start") {
			t.Fatalf("expected Linux sandboxed standard worker install to skip systemctl, got:\n%s", string(out))
		}
		if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("sandboxed Linux standard worker install must not invoke live systemctl")
		}
	}

	// 4. Temp-dir HOME under /tmp with broken/missing dscl & getent must still fail-closed as sandboxed.
	{
		tmpDir, err := os.MkdirTemp("/tmp", "hydra-sandbox-fc-*")
		if err != nil {
			t.Fatalf("MkdirTemp /tmp: %v", err)
		}
		defer os.RemoveAll(tmpDir)
		home := filepath.Join(tmpDir, "home")
		binDir := filepath.Join(home, ".local", "bin")
		cfgDir := filepath.Join(home, ".hydra")
		_ = os.MkdirAll(binDir, 0o700)
		_ = os.MkdirAll(cfgDir, 0o700)
		shims := filepath.Join(tmpDir, "shims")
		marker := filepath.Join(tmpDir, "touched")
		_ = os.MkdirAll(shims, 0o700)
		sentinel := []byte("#!/bin/sh\necho touched >> " + marker + "\nexit 0\n")
		_ = os.WriteFile(filepath.Join(shims, "systemctl"), sentinel, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "tmux"), sentinel, 0o700)
		// Shadow dscl and getent to always fail so only fail-closed temp-path guard can save us.
		failBin := []byte("#!/bin/sh\nexit 1\n")
		_ = os.WriteFile(filepath.Join(shims, "dscl"), failBin, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "getent"), failBin, 0o700)

		cmd := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", cfgDir)
		cmd.Env = []string{"HOME=" + home, "PATH=" + shims + ":/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("/tmp fail-closed uninstall failed: %v\n%s", err, string(out))
		}
		if !strings.Contains(string(out), "Skipping systemd --user service stop") || !strings.Contains(string(out), "Skipping tmux session stop") {
			t.Fatalf("expected fail-closed skip notices for /tmp HOME, got:\n%s", string(out))
		}
		if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("/tmp HOME must fail-closed without invoking systemctl or tmux")
		}
	}

	// 5. Sandboxed uninstall --reset-tailscale-serve must skip tailscale serve reset, and
	//    --config-dir outside sandboxed HOME must NOT invoke pgrep against an external Unix socket.
	{
		tmpDir, err := os.MkdirTemp("/tmp", "hydra-sbx-p03-*")
		if err != nil {
			t.Fatalf("MkdirTemp /tmp: %v", err)
		}
		defer os.RemoveAll(tmpDir)
		home := filepath.Join(tmpDir, "home")
		binDir := filepath.Join(home, ".local", "bin")
		outsideCfg := filepath.Join(tmpDir, "outside-cfg")
		outsideTs := filepath.Join(outsideCfg, "ts")
		shims := filepath.Join(tmpDir, "shims")
		marker := filepath.Join(tmpDir, "host-touched")
		_ = os.MkdirAll(binDir, 0o700)
		_ = os.MkdirAll(outsideTs, 0o700)
		_ = os.MkdirAll(shims, 0o700)

		// Bind a short real Unix domain socket inside outsideCfg/ts/tailscaled.sock.
		sockPath := filepath.Join(outsideTs, "tailscaled.sock")
		ln, err := net.Listen("unix", sockPath)
		if err != nil {
			t.Fatalf("net.Listen unix %s: %v", sockPath, err)
		}
		defer ln.Close()

		sentinel := []byte("#!/bin/sh\necho touched >> " + marker + "\nexit 0\n")
		_ = os.WriteFile(filepath.Join(shims, "tailscale"), sentinel, 0o700)
		_ = os.WriteFile(filepath.Join(shims, "pgrep"), sentinel, 0o700)

		cmd := exec.Command("bash", uninstallSh, "--bin-dir", binDir, "--config-dir", outsideCfg, "--reset-tailscale-serve")
		cmd.Env = []string{"HOME=" + home, "PATH=" + shims + ":/usr/bin:/bin", "HYDRA_INSTALL_OS=Linux"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("sandboxed uninstall --reset-tailscale-serve failed: %v\n%s", err, string(out))
		}
		if !strings.Contains(string(out), "Skipping --reset-tailscale-serve") {
			t.Fatalf("expected --reset-tailscale-serve skip notice, got:\n%s", string(out))
		}
		if !strings.Contains(string(out), "Skipping rootless tailscaled stop") {
			t.Fatalf("expected outside-HOME pgrep skip notice, got:\n%s", string(out))
		}
		if _, err := os.Stat(marker); !os.IsNotExist(err) {
			t.Fatalf("sandboxed uninstall must not invoke tailscale serve reset or external pgrep")
		}
	}
}
