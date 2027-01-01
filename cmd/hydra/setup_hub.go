package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/qr"
	"github.com/66Ronghua99/Hydra/internal/tailscale"
)

func runSetupHub(ctx context.Context, opts setupOptions, deps setupDeps, reader *bufio.Reader) error {
	if err := tailscale.ValidatePort(opts.httpsPort); err != nil {
		return fmt.Errorf("invalid --https-port: %w", err)
	}
	localTarget, cleanAddr, err := validateLoopbackHubAddr(opts.addr)
	if err != nil {
		return err
	}
	if hasControlCharsSetup(opts.allowedTailscaleUsers) {
		return fmt.Errorf("invalid --allowed-tailscale-users: must not contain control characters")
	}

	tsBin, err := tailscale.FindBinary(opts.tailscaleBin)
	if err != nil {
		return fmt.Errorf("locate tailscale CLI: %w (install Tailscale before running Hub setup)", err)
	}
	tsClient := &tailscale.Client{Bin: tsBin}

	statusCtx, cancelStatus := context.WithTimeout(ctx, tailscaleCmdTimeout)
	st, err := tsClient.Status(statusCtx)
	cancelStatus()
	if err != nil {
		return fmt.Errorf("check tailscale status: %w", err)
	}
	if !st.Running || !st.LoggedIn {
		return fmt.Errorf("Tailscale is not logged in (state=%q); run `tailscale up` and sign in before configuring Hydra Hub", st.BackendState)
	}
	if !st.MagicDNSEnabled || st.Self == nil || strings.TrimSpace(st.Self.DNSName) == "" {
		return fmt.Errorf("Tailscale MagicDNS is not enabled on this Tailnet; enable MagicDNS at %s and retry", tailscaleAdminDNSURL)
	}
	if !st.HTTPSEnabled {
		return fmt.Errorf("Tailscale HTTPS Certificates are not enabled on this Tailnet; enable HTTPS Certificates at %s and retry", tailscaleAdminDNSURL)
	}

	// Laptop / battery warning with explicit confirmation.
	if isLaptop, detail := deps.detectLaptop(ctx); isLaptop {
		_, _ = fmt.Fprintf(deps.stderr, "WARNING: Detected battery/laptop device (%s). Closing the lid or sleeping will disconnect remote Workers and mobile clients.\n", detail)
		if !opts.yes {
			ans, promptErr := promptLine(reader, deps.stderr, "Continue deploying Central Hub on this laptop? [y/N]: ")
			if promptErr != nil {
				return fmt.Errorf("laptop confirmation aborted: %w", promptErr)
			}
			ansLower := strings.ToLower(strings.TrimSpace(ans))
			if ansLower != "y" && ansLower != "yes" {
				return fmt.Errorf("aborted Hub setup on laptop device")
			}
		}
	}

	// Idempotent hub.db initialization (SEC-PR4-1: never overwrite existing DB; never pass secrets in argv).
	cleanDBPath, err := sanitizeFilePathArg("hub db path", opts.dbPath)
	if err != nil {
		return err
	}
	existingDB, err := checkExistingHubDB(cleanDBPath)
	if err != nil {
		return err
	}
	if existingDB {
		_, _ = fmt.Fprintf(deps.stdout, "Existing Hub database found at %s; preserving existing owner keys and credentials (skipping `hub init`).\n", cleanDBPath)
	} else {
		if err := ensurePrivateParentDir(cleanDBPath); err != nil {
			return err
		}
		password, vaultPass, err := resolveHubInitSecrets(deps)
		if err != nil {
			return err
		}
		hubBin, err := findSiblingOrPathBinary(opts.hubBin, "hub")
		if err != nil {
			return err
		}
		initCmd := exec.CommandContext(ctx, hubBin, "init", "--db", cleanDBPath)
		initCmd.Env = append(
			tailscale.SanitizedSubprocessEnv(os.Environ()),
			"HYDRA_PASSWORD="+password,
			"HYDRA_VAULT_PASSPHRASE="+vaultPass,
		)
		initCmd.Stdout = deps.stdout
		initCmd.Stderr = deps.stderr
		if err := initCmd.Run(); err != nil {
			return fmt.Errorf("hub init failed: %w", err)
		}
	}

	// Configure tailscale serve (strictly AllowFunnel=false).
	serveCtx, cancelServe := context.WithTimeout(ctx, tailscaleCmdTimeout)
	err = tsClient.ServeHTTPS(serveCtx, opts.httpsPort, localTarget)
	cancelServe()
	if err != nil {
		return fmt.Errorf("configure tailscale serve: %w", err)
	}

	// Verify Funnel remains disabled after configuring serve.
	verifyCtx, cancelVerify := context.WithTimeout(ctx, tailscaleCmdTimeout)
	serveSt, serveStErr := tsClient.ServeStatus(verifyCtx)
	cancelVerify()
	if serveStErr == nil && serveSt != nil && serveSt.FunnelEnabled {
		return fmt.Errorf("SECURITY ERROR: Tailscale Funnel is active on this node (public internet exposure); run `tailscale funnel off` and re-run setup")
	}

	rawOrigin := fmt.Sprintf("https://%s", st.Self.DNSName)
	if opts.httpsPort != tailscale.DefaultHTTPSPort {
		rawOrigin = fmt.Sprintf("https://%s:%d", st.Self.DNSName, opts.httpsPort)
	}
	hubOrigin, err := qr.NormalizeHubOrigin(rawOrigin)
	if err != nil {
		return fmt.Errorf("normalize Hub HTTPS origin: %w", err)
	}
	matrix, err := qr.Encode(hubOrigin)
	if err != nil {
		return fmt.Errorf("generate Hub QR code: %w", err)
	}

	_, _ = fmt.Fprintln(deps.stdout, "")
	_, _ = fmt.Fprintln(deps.stdout, "Hydra Hub Tailscale setup complete.")
	_, _ = fmt.Fprintf(deps.stdout, "Hub HTTPS URL (scan on phone over Tailscale): %s\n\n", hubOrigin)
	_, _ = io.WriteString(deps.stdout, qr.RenderTerminal(matrix, 2))
	_, _ = fmt.Fprintln(deps.stdout, "")

	serveCmd := fmt.Sprintf(
		"hub serve --db %s --addr %s --public-url %s --tailscale-serve --secure-cookies=true",
		shellSingleQuote(cleanDBPath),
		shellSingleQuote(cleanAddr),
		shellSingleQuote(hubOrigin),
	)
	if trimmedUsers := strings.TrimSpace(opts.allowedTailscaleUsers); trimmedUsers != "" {
		serveCmd += " --allowed-tailscale-users " + shellSingleQuote(trimmedUsers)
	}
	_, _ = fmt.Fprintln(deps.stdout, "Start Hydra Hub with:")
	_, _ = fmt.Fprintf(deps.stdout, "  %s\n", serveCmd)
	return nil
}

func resolveHubInitSecrets(deps setupDeps) (string, string, error) {
	pw := deps.getenv("HYDRA_PASSWORD")
	vault := deps.getenv("HYDRA_VAULT_PASSPHRASE")

	if pw == "" || vault == "" {
		if deps.stdinFile == nil || !deps.isTTY(deps.stdinFile) {
			return "", "", fmt.Errorf("initializing a new Hub non-interactively requires HYDRA_PASSWORD and HYDRA_VAULT_PASSPHRASE in environment (never pass secrets via CLI flags)")
		}
	}
	if pw == "" {
		p1, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "Owner login password (>= 8 chars, hidden): ")
		if err != nil {
			return "", "", fmt.Errorf("read Owner password: %w", err)
		}
		p2, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "Confirm Owner login password (hidden): ")
		if err != nil {
			return "", "", fmt.Errorf("confirm Owner password: %w", err)
		}
		if p1 != p2 {
			return "", "", fmt.Errorf("Owner login passwords did not match")
		}
		pw = p1
	}
	if vault == "" {
		v1, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "Owner Vault passphrase (>= 8 chars, hidden): ")
		if err != nil {
			return "", "", fmt.Errorf("read Vault passphrase: %w", err)
		}
		v2, err := deps.readHiddenTTY(deps.stdinFile, deps.stderr, "Confirm Owner Vault passphrase (hidden): ")
		if err != nil {
			return "", "", fmt.Errorf("confirm Vault passphrase: %w", err)
		}
		if v1 != v2 {
			return "", "", fmt.Errorf("Vault passphrases did not match")
		}
		vault = v1
	}
	if len(pw) < 8 || len(vault) < 8 {
		return "", "", fmt.Errorf("HYDRA_PASSWORD and HYDRA_VAULT_PASSPHRASE must both be at least 8 characters")
	}
	if hasControlCharsSetup(pw) || hasControlCharsSetup(vault) {
		return "", "", fmt.Errorf("password and vault passphrase must not contain control characters")
	}
	return pw, vault, nil
}

func validateLoopbackHubAddr(addr string) (localTarget, cleanAddr string, err error) {
	trimmed := strings.TrimSpace(addr)
	if trimmed == "" || hasControlCharsSetup(trimmed) {
		return "", "", fmt.Errorf("invalid --addr %q", addr)
	}
	host, portStr, splitErr := net.SplitHostPort(trimmed)
	if splitErr != nil {
		return "", "", fmt.Errorf("invalid --addr %q (expected loopback host:port, e.g. 127.0.0.1:8080): %w", addr, splitErr)
	}
	if _, pErr := tailscale.ValidatePortString(portStr); pErr != nil {
		return "", "", fmt.Errorf("invalid --addr port: %w", pErr)
	}
	lowerHost := strings.ToLower(strings.TrimSuffix(host, "."))
	if lowerHost != "localhost" {
		ip, ipErr := netip.ParseAddr(lowerHost)
		if ipErr != nil || !ip.Unmap().IsLoopback() {
			return "", "", fmt.Errorf("Hub --addr %q must bind to loopback (127.0.0.1, ::1, or localhost) when using Tailscale Serve", addr)
		}
	}
	joined := net.JoinHostPort(host, portStr)
	return "http://" + joined, joined, nil
}

func checkExistingHubDB(dbPath string) (bool, error) {
	info, err := os.Lstat(dbPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("lstat hub db %q: %w", dbPath, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("refusing symlink hub db path %q", dbPath)
	}
	if !info.Mode().IsRegular() {
		return false, fmt.Errorf("hub db path %q is not a regular file", dbPath)
	}
	return info.Size() > 0, nil
}

func ensurePrivateParentDir(filePath string) error {
	parent := filepath.Dir(filepath.Clean(filePath))
	if parent == "" || parent == "." {
		return nil
	}
	if err := os.MkdirAll(parent, 0o700); err != nil {
		return fmt.Errorf("create directory %q: %w", parent, err)
	}
	return nil
}
