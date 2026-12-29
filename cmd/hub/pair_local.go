package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/hub/store"
)

const (
	defaultPairLocalTTL = 120
	minPairLocalTTL     = 10
	maxPairLocalTTL     = 300
)

type pairLocalJSONOutput struct {
	Token            string `json:"token"`
	ExpiresAt        int64  `json:"expires_at"`
	OwnerFingerprint string `json:"owner_fingerprint"`
}

func runPairLocal(args []string) {
	if err := executePairLocal(args, os.Stdout); err != nil {
		log.Fatalf("%v", err)
	}
}

func executePairLocal(args []string, stdout io.Writer) error {
	return executePairLocalWithNow(args, stdout, time.Now)
}

func executePairLocalWithNow(args []string, stdout io.Writer, nowFn func() time.Time) error {
	fs := flag.NewFlagSet("pair-local", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	dbPath := fs.String("db", "", "Path to an existing, initialized Hub SQLite database")
	ttl := fs.Int("ttl", defaultPairLocalTTL, "Pairing token TTL in seconds (10..300)")
	jsonOut := fs.Bool("json", false, "Emit pairing token JSON to stdout (required)")
	if err := fs.Parse(args); err != nil {
		return fmt.Errorf("parse flags: %w", err)
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected positional arguments")
	}
	if stdout == nil {
		return fmt.Errorf("stdout writer is required")
	}
	if !*jsonOut {
		return fmt.Errorf("--json is required for pair-local")
	}
	if *ttl < minPairLocalTTL || *ttl > maxPairLocalTTL {
		return fmt.Errorf("--ttl must be between %d and %d seconds", minPairLocalTTL, maxPairLocalTTL)
	}

	if err := validateInitDBPath(*dbPath); err != nil {
		return err
	}
	trimmedDB := strings.TrimSpace(*dbPath)
	if hasDotDotPathSegment(trimmedDB) {
		return fmt.Errorf("invalid --db path: '..' segments are forbidden")
	}

	// Security Invariant [LM-PAIR-1]: strictly verify the target DB already exists,
	// is non-empty, regular, and non-symlink/reparse (including SQLite sidecars)
	// BEFORE opening SQLite so pair-local can NEVER silently create an empty hub.db.
	if err := validateExistingHubDBFiles(trimmedDB); err != nil {
		return err
	}

	st, err := store.OpenExisting(trimmedDB)
	if err != nil {
		return fmt.Errorf("open existing hub db: %w", err)
	}
	defer st.Close()

	owner, err := st.GetOwner()
	if err != nil {
		return fmt.Errorf("read hub owner: %w", err)
	}
	if owner == nil {
		return fmt.Errorf("hub not initialized")
	}
	pub, err := crypto.DecodePublicKey(owner.OwnerPubKey)
	if err != nil {
		return fmt.Errorf("hub not initialized: invalid owner public key: %w", err)
	}

	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn().Unix()

	if _, err := st.PrunePairingTokens(now); err != nil {
		return fmt.Errorf("prune pairing tokens: %w", err)
	}

	token, err := crypto.RandomToken("actrl_pair_", 24)
	if err != nil {
		return fmt.Errorf("generate pairing token: %w", err)
	}
	tokenHash := crypto.HashToken(token)
	expiresAt := now + int64(*ttl)

	if err := st.CreatePairingToken(tokenHash, expiresAt); err != nil {
		return fmt.Errorf("store pairing token: %w", err)
	}
	if err := st.AppendAudit("local-cli", "local_pairing_token_issued", fmt.Sprintf("ttl=%ds", *ttl), "127.0.0.1"); err != nil {
		return fmt.Errorf("append audit log: %w", err)
	}

	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	out := pairLocalJSONOutput{
		Token:            token,
		ExpiresAt:        expiresAt,
		OwnerFingerprint: crypto.PublicKeyFingerprint(pub),
	}
	if err := enc.Encode(out); err != nil {
		clear(buf.Bytes())
		return fmt.Errorf("encode pair-local output: %w", err)
	}
	payload := buf.Bytes()
	defer clear(payload)

	if _, err := stdout.Write(payload); err != nil {
		return fmt.Errorf("write pair-local output: %w", err)
	}
	return nil
}

func hasDotDotPathSegment(p string) bool {
	parts := strings.FieldsFunc(p, func(r rune) bool {
		return r == '/' || r == '\\'
	})
	for _, seg := range parts {
		if seg == ".." {
			return true
		}
	}
	return false
}

func validateExistingHubDBFiles(dbPath string) error {
	info, err := os.Lstat(dbPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("hub db does not exist: %w", err)
		}
		return fmt.Errorf("stat --db path: %w", err)
	}
	if fssec.IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to open symlink or reparse point hub db")
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("refusing to open non-regular hub db")
	}
	if info.Size() <= 0 {
		return fmt.Errorf("hub db is empty (not initialized)")
	}

	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		sidecar := dbPath + suffix
		sInfo, sErr := os.Lstat(sidecar)
		if sErr == nil {
			if fssec.IsReparseOrSymlink(sInfo) {
				return fmt.Errorf("refusing to open symlink or reparse point db sidecar %q", suffix)
			}
			if !sInfo.Mode().IsRegular() {
				return fmt.Errorf("refusing to open non-regular db sidecar %q", suffix)
			}
		} else if !errors.Is(sErr, os.ErrNotExist) {
			return fmt.Errorf("stat db sidecar %q: %w", suffix, sErr)
		}
	}
	return nil
}
