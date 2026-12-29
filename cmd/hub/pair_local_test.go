package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
	_ "modernc.org/sqlite"
)

func initTestHubDB(t *testing.T, dbPath string) initJSONOutput {
	t.Helper()
	var stdout bytes.Buffer
	err := executeInit(
		[]string{"--db", dbPath, "--stdin-json"},
		strings.NewReader(`{"password":"StrongPassword!123","vault_passphrase":"VaultPassphrase!456"}`),
		&stdout,
		func(string) string { return "" },
	)
	if err != nil {
		t.Fatalf("executeInit: %v", err)
	}
	var out initJSONOutput
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("decode initJSONOutput: %v", err)
	}
	return out
}

func TestExecutePairLocalSuccessConsumeReplayPruneAndAudit(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "hub.db")
	initOut := initTestHubDB(t, dbPath)

	fixedNow := time.Unix(1750000000, 0)
	nowFn := func() time.Time { return fixedNow }

	// Seed an expired token, a used token, and a still-active token to verify pruning.
	seedStore, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open seed: %v", err)
	}
	expiredHash := crypto.HashToken("actrl_pair_old_expired")
	usedHash := crypto.HashToken("actrl_pair_old_used")
	activeHash := crypto.HashToken("actrl_pair_other_active")
	if err := seedStore.CreatePairingToken(expiredHash, fixedNow.Unix()-1); err != nil {
		t.Fatalf("seed expired: %v", err)
	}
	if err := seedStore.CreatePairingToken(usedHash, fixedNow.Unix()+60); err != nil {
		t.Fatalf("seed used: %v", err)
	}
	if ok, err := seedStore.ConsumePairingToken(usedHash, fixedNow.Unix()); err != nil || !ok {
		t.Fatalf("consume used: (%v, %v)", ok, err)
	}
	if err := seedStore.CreatePairingToken(activeHash, fixedNow.Unix()+60); err != nil {
		t.Fatalf("seed active: %v", err)
	}
	_ = seedStore.Close()

	var stdout bytes.Buffer
	if err := executePairLocalWithNow([]string{"--db", dbPath, "--json"}, &stdout, nowFn); err != nil {
		t.Fatalf("executePairLocalWithNow: %v", err)
	}

	// Verify strict 3-key JSON output.
	var rawMap map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &rawMap); err != nil {
		t.Fatalf("stdout is not valid JSON: %v\nstdout=%q", err, stdout.String())
	}
	if len(rawMap) != 3 {
		t.Fatalf("expected exactly 3 JSON keys, got %d (%v)", len(rawMap), rawMap)
	}

	var out pairLocalJSONOutput
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("decode pairLocalJSONOutput: %v", err)
	}
	if !strings.HasPrefix(out.Token, "actrl_pair_") || len(out.Token) < len("actrl_pair_")+32 {
		t.Fatalf("unexpected pairing token format: %q", out.Token)
	}
	if out.ExpiresAt != fixedNow.Unix()+defaultPairLocalTTL {
		t.Fatalf("expires_at = %d, want %d", out.ExpiresAt, fixedNow.Unix()+defaultPairLocalTTL)
	}
	if out.OwnerFingerprint != initOut.OwnerFingerprint {
		t.Fatalf("owner_fingerprint = %q, want %q", out.OwnerFingerprint, initOut.OwnerFingerprint)
	}

	// Inspect raw SQLite tables: only token hash stored, expired/used pruned, audit clean.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("sql.Open inspect: %v", err)
	}
	defer rawDB.Close()

	var tokenCount int
	if err := rawDB.QueryRow(`SELECT COUNT(1) FROM pairing_tokens`).Scan(&tokenCount); err != nil {
		t.Fatalf("count pairing_tokens: %v", err)
	}
	if tokenCount != 2 {
		t.Fatalf("expected 2 pairing_tokens (active + newly minted after prune), got %d", tokenCount)
	}
	var plaintextCount int
	if err := rawDB.QueryRow(`SELECT COUNT(1) FROM pairing_tokens WHERE token_hash = ?`, out.Token).Scan(&plaintextCount); err != nil {
		t.Fatalf("check plaintext token: %v", err)
	}
	if plaintextCount != 0 {
		t.Fatalf("plaintext pairing token must NEVER be stored in pairing_tokens")
	}

	var actor, event, detail, ip string
	if err := rawDB.QueryRow(`SELECT actor, event, detail, ip FROM audit_logs ORDER BY id DESC LIMIT 1`).Scan(&actor, &event, &detail, &ip); err != nil {
		t.Fatalf("query audit_logs: %v", err)
	}
	if actor != "local-cli" || event != "local_pairing_token_issued" || detail != "ttl=120s" || ip != "127.0.0.1" {
		t.Fatalf("unexpected audit entry: actor=%q event=%q detail=%q ip=%q", actor, event, detail, ip)
	}
	tokenHash := crypto.HashToken(out.Token)
	if strings.Contains(detail, out.Token) || strings.Contains(detail, tokenHash[:8]) {
		t.Fatalf("audit detail leaked token or hash: %q", detail)
	}

	// Verify single-use consumption and replay rejection.
	verifyStore, err := store.OpenExisting(dbPath)
	if err != nil {
		t.Fatalf("store.OpenExisting: %v", err)
	}
	defer verifyStore.Close()

	if ok, err := verifyStore.ConsumePairingToken(tokenHash, fixedNow.Unix()); err != nil || !ok {
		t.Fatalf("first ConsumePairingToken: got (%v, %v), want (true, nil)", ok, err)
	}
	if ok, err := verifyStore.ConsumePairingToken(tokenHash, fixedNow.Unix()); err != nil || ok {
		t.Fatalf("replayed ConsumePairingToken must fail: got (%v, %v)", ok, err)
	}

	// Verify boundary TTLs (10s and 300s) succeed.
	for _, ttlArg := range []string{"10", "300"} {
		var b bytes.Buffer
		if err := executePairLocalWithNow([]string{"--db", dbPath, "--ttl", ttlArg, "--json"}, &b, nowFn); err != nil {
			t.Fatalf("executePairLocal(--ttl %s): %v", ttlArg, err)
		}
	}
}

func TestExecutePairLocalConcurrentWithLiveHubWAL(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "hub.db")
	initOut := initTestHubDB(t, dbPath)

	// Keep an open Hub store simulating a running Hub process.
	hubStore, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("store.Open live hub: %v", err)
	}
	defer hubStore.Close()

	// Exercise active concurrent writes from the running Hub alongside `pair-local`.
	errCh := make(chan error, 1)
	go func() {
		for i := 0; i < 5; i++ {
			if err := hubStore.AppendAudit("hub", "live_heartbeat", "ok", "127.0.0.1"); err != nil {
				errCh <- err
				return
			}
			time.Sleep(15 * time.Millisecond)
		}
		errCh <- nil
	}()

	var stdout bytes.Buffer
	if err := executePairLocal([]string{"--db", dbPath, "--ttl", "60", "--json"}, &stdout); err != nil {
		t.Fatalf("executePairLocal while Hub is live: %v", err)
	}
	if bgErr := <-errCh; bgErr != nil {
		t.Fatalf("live hub background audit write failed: %v", bgErr)
	}

	var out pairLocalJSONOutput
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("decode output: %v", err)
	}
	if out.OwnerFingerprint != initOut.OwnerFingerprint {
		t.Fatalf("owner_fingerprint = %q, want %q", out.OwnerFingerprint, initOut.OwnerFingerprint)
	}

	// Live Hub must immediately consume the pairing token once and reject replay.
	now := time.Now().Unix()
	hash := crypto.HashToken(out.Token)
	if ok, err := hubStore.ConsumePairingToken(hash, now); err != nil || !ok {
		t.Fatalf("live hub ConsumePairingToken: got (%v, %v), want (true, nil)", ok, err)
	}
	if ok, err := hubStore.ConsumePairingToken(hash, now); err != nil || ok {
		t.Fatalf("live hub ConsumePairingToken replay must fail: got (%v, %v)", ok, err)
	}
}

func TestExecutePairLocalFailClosedValidation(t *testing.T) {
	dir := t.TempDir()
	validDB := filepath.Join(dir, "valid.db")
	initTestHubDB(t, validDB)

	// Uninitialized DB (valid SQLite schema, no owner row).
	uninitDB := filepath.Join(dir, "uninit.db")
	stUninit, err := store.Open(uninitDB)
	if err != nil {
		t.Fatalf("store.Open uninit: %v", err)
	}
	_ = stUninit.Close()

	// DB with invalid owner public key.
	badKeyDB := filepath.Join(dir, "badkey.db")
	stBadKey, err := store.Open(badKeyDB)
	if err != nil {
		t.Fatalf("store.Open badkey: %v", err)
	}
	if err := stBadKey.InitOwner(store.OwnerAuth{
		PasswordHash:   "pw-hash",
		TOTPSecret:     "JBSWY3DPEHPK3PXP",
		VaultSalt:      []byte("0123456789abcdef"),
		OwnerPubKey:    "not-valid-ed25519-base64!!!",
		RecoveryHashes: []string{},
		JWTSecret:      []byte("0123456789abcdef0123456789abcdef"),
	}); err != nil {
		t.Fatalf("InitOwner badkey: %v", err)
	}
	_ = stBadKey.Close()

	// Empty 0-byte file.
	emptyDB := filepath.Join(dir, "empty.db")
	if err := os.WriteFile(emptyDB, nil, 0o600); err != nil {
		t.Fatalf("WriteFile empty: %v", err)
	}

	// Non-SQLite file.
	junkDB := filepath.Join(dir, "junk.db")
	if err := os.WriteFile(junkDB, []byte("not a sqlite database"), 0o600); err != nil {
		t.Fatalf("WriteFile junk: %v", err)
	}

	// Directory path.
	dirDB := filepath.Join(dir, "dir.db")
	if err := os.MkdirAll(dirDB, 0o700); err != nil {
		t.Fatalf("MkdirAll dirDB: %v", err)
	}

	missingDB := filepath.Join(dir, "does-not-exist.db")

	cases := []struct {
		name    string
		args    []string
		wantErr string
	}{
		{name: "missing --json flag", args: []string{"--db", validDB}, wantErr: "--json"},
		{name: "missing --db flag", args: []string{"--json"}, wantErr: "--db"},
		{name: "memory db rejected", args: []string{"--db", ":memory:", "--json"}, wantErr: "filesystem path"},
		{name: "file uri rejected", args: []string{"--db", "file:hub.db", "--json"}, wantErr: "filesystem path"},
		{name: "dotdot traversal rejected", args: []string{"--db", dir + string(os.PathSeparator) + "sub" + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "valid.db", "--json"}, wantErr: ".."},
		{name: "ttl zero rejected", args: []string{"--db", validDB, "--ttl", "0", "--json"}, wantErr: "--ttl"},
		{name: "ttl negative rejected", args: []string{"--db", validDB, "--ttl", "-5", "--json"}, wantErr: "--ttl"},
		{name: "ttl below minimum (9) rejected", args: []string{"--db", validDB, "--ttl", "9", "--json"}, wantErr: "--ttl"},
		{name: "ttl above maximum (301) rejected", args: []string{"--db", validDB, "--ttl", "301", "--json"}, wantErr: "--ttl"},
		{name: "unexpected positional arg rejected", args: []string{"--db", validDB, "--json", "extra"}, wantErr: "positional"},
		{name: "nonexistent db rejected", args: []string{"--db", missingDB, "--json"}, wantErr: "does not exist"},
		{name: "empty 0-byte db rejected", args: []string{"--db", emptyDB, "--json"}, wantErr: "empty"},
		{name: "directory db rejected", args: []string{"--db", dirDB, "--json"}, wantErr: "non-regular"},
		{name: "uninitialized db rejected", args: []string{"--db", uninitDB, "--json"}, wantErr: "hub not initialized"},
		{name: "corrupt owner pubkey rejected", args: []string{"--db", badKeyDB, "--json"}, wantErr: "hub not initialized"},
		{name: "non-sqlite file rejected", args: []string{"--db", junkDB, "--json"}, wantErr: "open existing hub db"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var stdout bytes.Buffer
			err := executePairLocal(tc.args, &stdout)
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("error = %q, want substring %q", err.Error(), tc.wantErr)
			}
			if stdout.Len() != 0 {
				t.Fatalf("expected empty stdout on failure, got %q", stdout.String())
			}
		})
	}

	// Nonexistent DB must NEVER have been silently created.
	if _, err := os.Lstat(missingDB); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("pair-local must never create missing db, stat err=%v", err)
	}
	// Empty 0-byte DB must remain untouched (0 bytes).
	if info, err := os.Lstat(emptyDB); err != nil || info.Size() != 0 {
		t.Fatalf("empty db must remain untouched 0 bytes, info=%v err=%v", info, err)
	}

	// Non-regular sidecar (directory at -wal) must fail closed on all platforms.
	nonRegSidecarDB := filepath.Join(dir, "nonreg-sidecar.db")
	initTestHubDB(t, nonRegSidecarDB)
	_ = os.Remove(nonRegSidecarDB + "-wal")
	if err := os.MkdirAll(nonRegSidecarDB+"-wal", 0o700); err != nil {
		t.Fatalf("MkdirAll -wal: %v", err)
	}
	var nonRegOut bytes.Buffer
	if err := executePairLocal([]string{"--db", nonRegSidecarDB, "--json"}, &nonRegOut); err == nil || !strings.Contains(err.Error(), "sidecar") {
		t.Fatalf("expected non-regular -wal sidecar rejected, got err=%v", err)
	}
	if nonRegOut.Len() != 0 {
		t.Fatalf("expected empty stdout on non-regular sidecar error, got %q", nonRegOut.String())
	}

	// Symlink DB and symlink SQLite sidecars (-wal/-shm/-journal) must fail closed on Unix.
	if runtime.GOOS != "windows" {
		linkDB := filepath.Join(dir, "link.db")
		if err := os.Symlink(validDB, linkDB); err != nil {
			t.Fatalf("Symlink db: %v", err)
		}
		var out bytes.Buffer
		if err := executePairLocal([]string{"--db", linkDB, "--json"}, &out); err == nil || !strings.Contains(err.Error(), "symlink") {
			t.Fatalf("expected symlink db rejected, got err=%v", err)
		}
		if out.Len() != 0 {
			t.Fatalf("expected empty stdout on symlink db error")
		}

		for _, suffix := range []string{"-wal", "-shm", "-journal"} {
			t.Run("symlink_sidecar_"+suffix, func(t *testing.T) {
				subDir := t.TempDir()
				db := filepath.Join(subDir, "hub.db")
				initTestHubDB(t, db)
				_ = os.Remove(db + suffix)
				decoy := filepath.Join(subDir, "decoy.txt")
				if err := os.WriteFile(decoy, []byte("x"), 0o600); err != nil {
					t.Fatalf("WriteFile decoy: %v", err)
				}
				if err := os.Symlink(decoy, db+suffix); err != nil {
					t.Fatalf("Symlink %s: %v", suffix, err)
				}
				var b bytes.Buffer
				err := executePairLocal([]string{"--db", db, "--json"}, &b)
				if err == nil || !strings.Contains(err.Error(), "symlink") {
					t.Fatalf("expected symlink sidecar %s rejected, got err=%v", suffix, err)
				}
				if b.Len() != 0 {
					t.Fatalf("expected empty stdout on symlink sidecar %s error", suffix)
				}
			})
		}
	}
}
