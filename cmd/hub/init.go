package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
)

const (
	maxInitStdinJSONBytes = 8 * 1024
	minInitSecretBytes    = 8
	maxInitSecretBytes    = 1024
)

type initStdinPayload struct {
	Password        string `json:"password"`
	VaultPassphrase string `json:"vault_passphrase"`
}

type initJSONOutput struct {
	TOTPSecret       string   `json:"totp_secret"`
	OTPAuthURI       string   `json:"otpauth_uri"`
	OwnerFingerprint string   `json:"owner_fingerprint"`
	RecoveryCodes    []string `json:"recovery_codes"`
}

func runInit(args []string) {
	if err := executeInit(args, os.Stdin, os.Stdout, os.Getenv); err != nil {
		log.Fatalf("%v", err)
	}
}

func executeInit(args []string, stdin io.Reader, stdout io.Writer, getenv func(string) string) error {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	dbPath := fs.String("db", "hub.db", "SQLite database path")
	password := fs.String("password", "", "Owner login password (8..1024 bytes; falls back to HYDRA_PASSWORD / ACTRLS_PASSWORD)")
	vaultPass := fs.String("vault-passphrase", "", "Owner vault passphrase for signing key derivation (8..1024 bytes; falls back to HYDRA_VAULT_PASSPHRASE / ACTRLS_VAULT_PASSPHRASE)")
	stdinJSON := fs.Bool("stdin-json", false, "Read {\"password\",\"vault_passphrase\"} JSON from stdin (<= 8 KiB) and emit initialization JSON to stdout")
	if err := fs.Parse(args); err != nil {
		return fmt.Errorf("parse flags: %w", err)
	}

	if err := validateInitDBPath(*dbPath); err != nil {
		return err
	}

	var pwBytes, vaultBytes []byte
	defer func() {
		clear(pwBytes)
		clear(vaultBytes)
	}()

	if *stdinJSON {
		if *password != "" || *vaultPass != "" {
			return fmt.Errorf("--stdin-json cannot be combined with --password or --vault-passphrase")
		}
		var err error
		pwBytes, vaultBytes, err = readInitStdinJSON(stdin)
		if err != nil {
			return err
		}
	} else {
		pwVal := *password
		if pwVal == "" {
			pwVal = getenvRawFallback(getenv, "HYDRA_PASSWORD", "ACTRLS_PASSWORD")
		}
		vaultVal := *vaultPass
		if vaultVal == "" {
			vaultVal = getenvRawFallback(getenv, "HYDRA_VAULT_PASSPHRASE", "ACTRLS_VAULT_PASSPHRASE")
		}
		pwBytes = []byte(pwVal)
		vaultBytes = []byte(vaultVal)
	}

	if err := validateInitSecret("password", pwBytes); err != nil {
		return err
	}
	if err := validateInitSecret("vault_passphrase", vaultBytes); err != nil {
		return err
	}

	st, err := store.Open(*dbPath)
	if err != nil {
		return fmt.Errorf("open db: %w", err)
	}
	defer st.Close()

	// Fail closed before performing KDF or credential generation if owner already exists.
	if existing, err := st.GetOwner(); err != nil {
		return fmt.Errorf("check existing owner: %w", err)
	} else if existing != nil {
		return store.ErrOwnerAlreadyInitialized
	}

	pwHash, err := crypto.HashPassword(string(pwBytes))
	if err != nil {
		return fmt.Errorf("hash password: %w", err)
	}
	totpSecret, err := crypto.GenerateTOTPSecret()
	if err != nil {
		return fmt.Errorf("totp secret: %w", err)
	}
	vaultSalt := make([]byte, 16)
	if _, err := rand.Read(vaultSalt); err != nil {
		return fmt.Errorf("generate vault salt: %w", err)
	}
	ownerPub, ownerPriv, err := crypto.DeriveOwnerKeyFromPassphrase(string(vaultBytes), vaultSalt)
	if err != nil {
		return fmt.Errorf("derive owner key: %w", err)
	}
	clear(ownerPriv)

	jwtSecret := make([]byte, 32)
	defer clear(jwtSecret)
	if _, err := rand.Read(jwtSecret); err != nil {
		return fmt.Errorf("generate jwt secret: %w", err)
	}

	recoveryPlain, err := crypto.GenerateRecoveryCodes(8)
	if err != nil {
		return fmt.Errorf("recovery codes: %w", err)
	}
	recoveryHashes := make([]string, 0, len(recoveryPlain))
	for _, rc := range recoveryPlain {
		h, err := crypto.HashPassword(rc)
		if err != nil {
			return fmt.Errorf("hash recovery code: %w", err)
		}
		recoveryHashes = append(recoveryHashes, h)
	}

	if err := st.InitOwner(store.OwnerAuth{
		PasswordHash:   pwHash,
		TOTPSecret:     totpSecret,
		VaultSalt:      vaultSalt,
		OwnerPubKey:    crypto.EncodePublicKey(ownerPub),
		RecoveryHashes: recoveryHashes,
		JWTSecret:      jwtSecret,
	}); err != nil {
		return fmt.Errorf("init owner: %w", err)
	}

	fp := crypto.PublicKeyFingerprint(ownerPub)
	if *stdinJSON {
		out := initJSONOutput{
			TOTPSecret:       totpSecret,
			OTPAuthURI:       buildOTPAuthURI(totpSecret),
			OwnerFingerprint: fp,
			RecoveryCodes:    recoveryPlain,
		}
		enc := json.NewEncoder(stdout)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(out); err != nil {
			return fmt.Errorf("encode init output: %w", err)
		}
		return nil
	}

	fmt.Fprintln(stdout, "Hydra Hub initialized successfully.")
	fmt.Fprintf(stdout, "TOTP Secret (add to authenticator app): %s\n", totpSecret)
	fmt.Fprintf(stdout, "Owner Public Key Fingerprint: %s\n", fp)
	fmt.Fprintf(stdout, "Vault Salt (base64): %s\n", base64.StdEncoding.EncodeToString(vaultSalt))
	fmt.Fprintln(stdout, "Recovery Codes (save offline, shown once):")
	for _, rc := range recoveryPlain {
		fmt.Fprintf(stdout, "  - %s\n", rc)
	}
	return nil
}

func readInitStdinJSON(r io.Reader) ([]byte, []byte, error) {
	if r == nil {
		return nil, nil, fmt.Errorf("stdin reader is required for --stdin-json")
	}
	raw, err := io.ReadAll(io.LimitReader(r, maxInitStdinJSONBytes+1))
	defer clear(raw)
	if err != nil {
		return nil, nil, fmt.Errorf("read stdin JSON: %w", err)
	}
	if len(raw) == 0 || len(bytes.TrimSpace(raw)) == 0 {
		return nil, nil, fmt.Errorf("stdin JSON payload is empty")
	}
	if len(raw) > maxInitStdinJSONBytes {
		return nil, nil, fmt.Errorf("stdin JSON payload exceeds %d byte limit", maxInitStdinJSONBytes)
	}

	var payload initStdinPayload
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&payload); err != nil {
		// Never echo raw stdin bytes or parse details that could contain secrets.
		return nil, nil, fmt.Errorf("invalid stdin JSON payload")
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, nil, fmt.Errorf("invalid stdin JSON payload: trailing data")
	}

	pw := []byte(payload.Password)
	vault := []byte(payload.VaultPassphrase)
	return pw, vault, nil
}

func validateInitSecret(field string, b []byte) error {
	if len(b) < minInitSecretBytes || len(b) > maxInitSecretBytes {
		return fmt.Errorf("%s must be between %d and %d bytes", field, minInitSecretBytes, maxInitSecretBytes)
	}
	if len(bytes.TrimSpace(b)) == 0 {
		return fmt.Errorf("%s must not be blank or whitespace-only", field)
	}
	if bytes.IndexByte(b, 0) >= 0 {
		return fmt.Errorf("%s must not contain NUL bytes", field)
	}
	return nil
}

func validateInitDBPath(dbPath string) error {
	trimmed := strings.TrimSpace(dbPath)
	if trimmed == "" {
		return fmt.Errorf("--db path must not be empty")
	}
	if trimmed == ":memory:" || strings.HasPrefix(trimmed, "file:") {
		return fmt.Errorf("--db must be a filesystem path")
	}
	if runtime.GOOS == "windows" {
		if err := fssec.ValidateWindowsPathSyntax(trimmed); err != nil {
			if relErr := fssec.ValidateWindowsRelPathSyntax(trimmed); relErr != nil {
				return fmt.Errorf("invalid --db path: %w", err)
			}
		}
	} else if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
		return fmt.Errorf("invalid --db path: %w", err)
	}
	if info, err := os.Lstat(trimmed); err == nil {
		if fssec.IsReparseOrSymlink(info) {
			return fmt.Errorf("refusing to initialize hub db at symlink or reparse point")
		}
		if !info.Mode().IsRegular() {
			return fmt.Errorf("refusing to initialize hub db at non-regular path")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("stat --db path: %w", err)
	}
	return nil
}

func buildOTPAuthURI(totpSecret string) string {
	q := url.Values{}
	q.Set("secret", totpSecret)
	q.Set("issuer", "Hydra")
	q.Set("algorithm", "SHA1")
	q.Set("digits", "6")
	q.Set("period", "30")
	return "otpauth://totp/Hydra:owner?" + q.Encode()
}
