package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/hub/store"
)

func TestExecuteInitStdinJSONSuccessAndFailClosedRepeat(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "hub-data", "hub.db")

	var stdout bytes.Buffer
	stdin := strings.NewReader(`{"password":"StrongPassword!123","vault_passphrase":"VaultPassphrase!456"}`)
	if err := executeInit([]string{"--db", dbPath, "--stdin-json"}, stdin, &stdout, func(string) string { return "" }); err != nil {
		t.Fatalf("executeInit(--stdin-json): %v", err)
	}

	// Stdout must be strictly a single JSON object with the frozen 4 keys.
	var rawMap map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &rawMap); err != nil {
		t.Fatalf("stdout is not valid JSON: %v\nstdout=%q", err, stdout.String())
	}
	if len(rawMap) != 4 {
		t.Fatalf("expected exactly 4 JSON keys, got %d (%v)", len(rawMap), rawMap)
	}

	var out initJSONOutput
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("decode initJSONOutput: %v", err)
	}
	if len(out.TOTPSecret) < 16 {
		t.Fatalf("unexpected totp_secret: %q", out.TOTPSecret)
	}
	if !strings.HasPrefix(out.OTPAuthURI, "otpauth://totp/") || !strings.Contains(out.OTPAuthURI, "secret="+out.TOTPSecret) {
		t.Fatalf("unexpected otpauth_uri: %q", out.OTPAuthURI)
	}
	if !strings.HasPrefix(out.OwnerFingerprint, "ed25519:") {
		t.Fatalf("unexpected owner_fingerprint: %q", out.OwnerFingerprint)
	}
	if len(out.RecoveryCodes) != 8 {
		t.Fatalf("expected 8 recovery_codes, got %d", len(out.RecoveryCodes))
	}

	// Verify DB file created with private permissions and valid owner_auth record.
	info, err := os.Lstat(dbPath)
	if err != nil {
		t.Fatalf("Lstat db: %v", err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("db perm = %o, want 0600", info.Mode().Perm())
	}
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	ownerBefore, err := st.GetOwner()
	if err != nil {
		st.Close()
		t.Fatalf("GetOwner: %v", err)
	}
	st.Close()

	// Repeat initialization on the same DB MUST fail closed and NEVER overwrite owner_auth.
	var stdout2 bytes.Buffer
	err = executeInit(
		[]string{"--db", dbPath, "--stdin-json"},
		strings.NewReader(`{"password":"AnotherPassword!999","vault_passphrase":"AnotherVaultPass!999"}`),
		&stdout2,
		func(string) string { return "" },
	)
	if !errors.Is(err, store.ErrOwnerAlreadyInitialized) {
		t.Fatalf("repeat init error = %v, want ErrOwnerAlreadyInitialized", err)
	}
	if stdout2.Len() != 0 {
		t.Fatalf("expected empty stdout on failed repeat init, got %q", stdout2.String())
	}

	st2, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("reopen store: %v", err)
	}
	defer st2.Close()
	ownerAfter, err := st2.GetOwner()
	if err != nil {
		t.Fatalf("GetOwner after repeat: %v", err)
	}
	if ownerAfter.OwnerPubKey != ownerBefore.OwnerPubKey || ownerAfter.TOTPSecret != ownerBefore.TOTPSecret {
		t.Fatalf("owner_auth was modified by rejected repeat init")
	}
}

func TestExecuteInitStdinJSONValidationAndNoSecretEcho(t *testing.T) {
	dir := t.TempDir()
	secretProbe := "SUPER_SECRET_NEVER_ECHO_987654"

	cases := []struct {
		name  string
		args  []string
		stdin string
	}{
		{
			name:  "empty stdin",
			stdin: "",
		},
		{
			name:  "password too short",
			stdin: `{"password":"short","vault_passphrase":"ValidVaultPass123"}`,
		},
		{
			name:  "vault_passphrase too short",
			stdin: `{"password":"ValidPassword123","vault_passphrase":"short"}`,
		},
		{
			name:  "password too long > 1024",
			stdin: `{"password":"` + strings.Repeat("a", 1025) + `","vault_passphrase":"ValidVaultPass123"}`,
		},
		{
			name:  "vault_passphrase too long > 1024",
			stdin: `{"password":"ValidPassword123","vault_passphrase":"` + strings.Repeat("b", 1025) + `"}`,
		},
		{
			name:  "whitespace only password",
			stdin: `{"password":"        ","vault_passphrase":"ValidVaultPass123"}`,
		},
		{
			name:  "nul byte in password",
			stdin: `{"password":"valid\u0000pass","vault_passphrase":"ValidVaultPass123"}`,
		},
		{
			name:  "nul byte in vault_passphrase",
			stdin: `{"password":"ValidPassword123","vault_passphrase":"valid\u0000vault"}`,
		},
		{
			name:  "stdin exceeds 8KiB",
			stdin: `{"password":"` + secretProbe + `","vault_passphrase":"` + strings.Repeat("x", 9000) + `"}`,
		},
		{
			name:  "unknown field rejected without echoing secret",
			stdin: `{"password":"` + secretProbe + `","vault_passphrase":"ValidVaultPass123","extra":1}`,
		},
		{
			name:  "malformed json rejected without echoing secret",
			stdin: `{"password":"` + secretProbe + `", broken`,
		},
		{
			name:  "trailing data rejected",
			stdin: `{"password":"ValidPassword123","vault_passphrase":"ValidVaultPass123"} {"extra":true}`,
		},
		{
			name:  "forbid mixing --stdin-json and --password",
			args:  []string{"--password", secretProbe},
			stdin: `{"password":"ValidPassword123","vault_passphrase":"ValidVaultPass123"}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dbPath := filepath.Join(dir, strings.ReplaceAll(tc.name, " ", "_")+".db")
			args := append([]string{"--db", dbPath, "--stdin-json"}, tc.args...)
			var stdout bytes.Buffer
			err := executeInit(args, strings.NewReader(tc.stdin), &stdout, func(string) string { return "" })
			if err == nil {
				t.Fatalf("expected error for case %q, got nil", tc.name)
			}
			if stdout.Len() != 0 {
				t.Fatalf("expected empty stdout on error, got %q", stdout.String())
			}
			if strings.Contains(err.Error(), secretProbe) {
				t.Fatalf("error message leaked secret probe: %v", err)
			}
		})
	}

	// Symlink DB path must be rejected fail-closed.
	if runtime.GOOS != "windows" {
		target := filepath.Join(dir, "real.db")
		if err := os.WriteFile(target, nil, 0o600); err != nil {
			t.Fatalf("write target: %v", err)
		}
		link := filepath.Join(dir, "link.db")
		if err := os.Symlink(target, link); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		var stdout bytes.Buffer
		err := executeInit(
			[]string{"--db", link, "--stdin-json"},
			strings.NewReader(`{"password":"ValidPassword123","vault_passphrase":"ValidVaultPass123"}`),
			&stdout,
			func(string) string { return "" },
		)
		if err == nil {
			t.Fatalf("expected symlink db path rejected")
		}
	}
}
