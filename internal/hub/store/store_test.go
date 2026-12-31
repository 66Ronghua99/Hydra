//go:build !nosqlite && !android && !ios

package store

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/crypto"
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "hub.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func validOwnerAuth(recoveryHashes []string) OwnerAuth {
	return OwnerAuth{
		PasswordHash:   "pw-hash",
		TOTPSecret:     "JBSWY3DPEHPK3PXP",
		VaultSalt:      []byte("0123456789abcdef"),
		OwnerPubKey:    "pubkey-b64",
		RecoveryHashes: recoveryHashes,
		JWTSecret:      []byte("0123456789abcdef0123456789abcdef"),
	}
}

func TestOpenPermissionsAndPureRelaySchema(t *testing.T) {
	nestedDir := filepath.Join(t.TempDir(), "nested", "hubdata")
	dbPath := filepath.Join(nestedDir, "hub.db")

	s, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()

	dirInfo, err := os.Stat(nestedDir)
	if err != nil {
		t.Fatalf("Stat dir: %v", err)
	}
	if runtime.GOOS != "windows" {
		if perm := dirInfo.Mode().Perm(); perm != 0o700 {
			t.Fatalf("expected db parent dir mode 0700, got %04o", perm)
		}
	}

	fileInfo, err := os.Stat(dbPath)
	if err != nil {
		t.Fatalf("Stat db file: %v", err)
	}
	if runtime.GOOS != "windows" {
		if perm := fileInfo.Mode().Perm(); perm != 0o600 {
			t.Fatalf("expected db file mode 0600, got %04o", perm)
		}
	}

	// Pure Relay Hub invariant: ONLY the 7 minimal tables may exist.
	rows, err := s.db.Query(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
	if err != nil {
		t.Fatalf("query sqlite_master: %v", err)
	}
	defer rows.Close()

	var tables []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatalf("scan table name: %v", err)
		}
		tables = append(tables, name)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows err: %v", err)
	}

	want := []string{
		"audit_logs",
		"client_devices",
		"hub_settings",
		"machines",
		"notifiers",
		"owner_auth",
		"pairing_tokens",
	}
	sort.Strings(want)
	if !reflect.DeepEqual(tables, want) {
		t.Fatalf("Pure Relay Hub schema violation: got tables %v, want exact set %v", tables, want)
	}

	// Verify :memory: opens cleanly without creating files.
	memStore, err := Open(":memory:")
	if err != nil {
		t.Fatalf("Open :memory:: %v", err)
	}
	defer memStore.Close()

	// Empty path rejected.
	if _, err := Open("   "); err == nil {
		t.Fatalf("expected error for empty db path")
	}
}

func TestOwnerInitGetAndSingleOwnerInvariant(t *testing.T) {
	s := openTestStore(t)

	// Missing owner returns (nil, nil).
	got, err := s.GetOwner()
	if err != nil || got != nil {
		t.Fatalf("GetOwner before init: got (%v, %v), want (nil, nil)", got, err)
	}

	// Validation rejects missing required fields.
	badCases := []struct {
		name string
		o    OwnerAuth
	}{
		{"missing password", OwnerAuth{TOTPSecret: "T", VaultSalt: []byte("s"), OwnerPubKey: "k", JWTSecret: []byte("j")}},
		{"missing totp", OwnerAuth{PasswordHash: "p", VaultSalt: []byte("s"), OwnerPubKey: "k", JWTSecret: []byte("j")}},
		{"missing vault salt", OwnerAuth{PasswordHash: "p", TOTPSecret: "T", OwnerPubKey: "k", JWTSecret: []byte("j")}},
		{"missing owner pubkey", OwnerAuth{PasswordHash: "p", TOTPSecret: "T", VaultSalt: []byte("s"), JWTSecret: []byte("j")}},
		{"missing jwt secret", OwnerAuth{PasswordHash: "p", TOTPSecret: "T", VaultSalt: []byte("s"), OwnerPubKey: "k"}},
	}
	for _, tc := range badCases {
		if err := s.InitOwner(tc.o); err == nil {
			t.Fatalf("InitOwner(%s): expected validation error", tc.name)
		}
	}

	// Valid init (nil RecoveryHashes normalized to empty slice).
	want := validOwnerAuth(nil)
	if err := s.InitOwner(want); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}

	got, err = s.GetOwner()
	if err != nil || got == nil {
		t.Fatalf("GetOwner after init: got (%v, %v)", got, err)
	}
	if got.PasswordHash != want.PasswordHash ||
		got.TOTPSecret != want.TOTPSecret ||
		!bytes.Equal(got.VaultSalt, want.VaultSalt) ||
		got.OwnerPubKey != want.OwnerPubKey ||
		!bytes.Equal(got.JWTSecret, want.JWTSecret) ||
		len(got.RecoveryHashes) != 0 {
		t.Fatalf("GetOwner mismatch: got %+v, want %+v", got, want)
	}

	// Duplicate InitOwner must be rejected by single-owner CHECK(id = 1) PK constraint.
	if err := s.InitOwner(validOwnerAuth([]string{})); err == nil {
		t.Fatalf("duplicate InitOwner must fail")
	}
}

func TestConsumeRecoveryCodeSingleUseAndNormalization(t *testing.T) {
	s := openTestStore(t)

	// Missing owner returns false, nil cleanly.
	ok, err := s.ConsumeRecoveryCode("ABCDE-12345")
	if err != nil || ok {
		t.Fatalf("ConsumeRecoveryCode without owner: got (%v, %v), want (false, nil)", ok, err)
	}

	h1, err := crypto.HashPassword("ABCDE-12345")
	if err != nil {
		t.Fatalf("HashPassword 1: %v", err)
	}
	h2, err := crypto.HashPassword("FGHIJ-67890")
	if err != nil {
		t.Fatalf("HashPassword 2: %v", err)
	}
	if err := s.InitOwner(validOwnerAuth([]string{h1, h2})); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}

	// Empty / whitespace code returns false, nil.
	if ok, err := s.ConsumeRecoveryCode("   "); err != nil || ok {
		t.Fatalf("empty recovery code: got (%v, %v), want (false, nil)", ok, err)
	}

	// Wrong code returns false, nil.
	if ok, err := s.ConsumeRecoveryCode("WRONG-00000"); err != nil || ok {
		t.Fatalf("wrong recovery code: got (%v, %v), want (false, nil)", ok, err)
	}

	// Trimmed and case-insensitive normalization matches h1.
	if ok, err := s.ConsumeRecoveryCode("  abcde-12345 \n"); err != nil || !ok {
		t.Fatalf("first ConsumeRecoveryCode expected true, got ok=%v err=%v", ok, err)
	}

	// Replay must fail.
	if ok, err := s.ConsumeRecoveryCode("ABCDE-12345"); err != nil || ok {
		t.Fatalf("second ConsumeRecoveryCode must fail, got ok=%v err=%v", ok, err)
	}

	// Concurrent consumption of the remaining code: exactly one caller wins.
	var wins atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			consumed, cErr := s.ConsumeRecoveryCode("fghij-67890")
			if cErr != nil {
				t.Errorf("concurrent ConsumeRecoveryCode error: %v", cErr)
				return
			}
			if consumed {
				wins.Add(1)
			}
		}()
	}
	wg.Wait()
	if got := wins.Load(); got != 1 {
		t.Fatalf("expected exactly 1 concurrent recovery code win, got %d", got)
	}

	// Verify owner now has zero recovery hashes left.
	owner, err := s.GetOwner()
	if err != nil {
		t.Fatalf("GetOwner: %v", err)
	}
	if len(owner.RecoveryHashes) != 0 {
		t.Fatalf("expected 0 remaining recovery hashes, got %d", len(owner.RecoveryHashes))
	}
}

func TestConsumeRecoveryCodeConcurrentDistinctCodesCASRetry(t *testing.T) {
	s := openTestStore(t)

	h1, err := crypto.HashPassword("AAAAA-11111")
	if err != nil {
		t.Fatalf("HashPassword 1: %v", err)
	}
	h2, err := crypto.HashPassword("BBBBB-22222")
	if err != nil {
		t.Fatalf("HashPassword 2: %v", err)
	}
	if err := s.InitOwner(validOwnerAuth([]string{h1, h2})); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}

	start := make(chan struct{})
	var wins atomic.Int32
	var wg sync.WaitGroup
	for _, code := range []string{"AAAAA-11111", "BBBBB-22222"} {
		wg.Add(1)
		go func(c string) {
			defer wg.Done()
			<-start
			ok, cErr := s.ConsumeRecoveryCode(c)
			if cErr != nil {
				t.Errorf("ConsumeRecoveryCode(%s): %v", c, cErr)
				return
			}
			if ok {
				wins.Add(1)
			}
		}(code)
	}
	close(start)
	wg.Wait()

	if got := wins.Load(); got != 2 {
		t.Fatalf("expected both distinct recovery codes to succeed via CAS retry, got %d", got)
	}
	owner, err := s.GetOwner()
	if err != nil {
		t.Fatalf("GetOwner: %v", err)
	}
	if len(owner.RecoveryHashes) != 0 {
		t.Fatalf("expected 0 remaining recovery hashes, got %d", len(owner.RecoveryHashes))
	}
}

func TestPairingTokenSingleUseExpiryAndConcurrency(t *testing.T) {
	s := openTestStore(t)

	// Empty token hash rejected on create, returns false on consume.
	if err := s.CreatePairingToken("", 2000); err == nil {
		t.Fatalf("expected error for empty pairing token hash")
	}
	if ok, err := s.ConsumePairingToken("", 1500); err != nil || ok {
		t.Fatalf("empty ConsumePairingToken: got (%v, %v)", ok, err)
	}

	// Unknown token returns false, nil.
	if ok, err := s.ConsumePairingToken(crypto.HashToken("missing"), 1500); err != nil || ok {
		t.Fatalf("unknown ConsumePairingToken: got (%v, %v)", ok, err)
	}

	// Single-use token succeeds once, replay fails.
	th := crypto.HashToken("actrl_pair_abc")
	if err := s.CreatePairingToken(th, 2000); err != nil {
		t.Fatalf("CreatePairingToken: %v", err)
	}
	if ok, err := s.ConsumePairingToken(th, 1500); err != nil || !ok {
		t.Fatalf("first ConsumePairingToken expected true, got ok=%v err=%v", ok, err)
	}
	if ok, err := s.ConsumePairingToken(th, 1500); err != nil || ok {
		t.Fatalf("replayed ConsumePairingToken must fail, got ok=%v err=%v", ok, err)
	}

	// Boundary: expires_at == now is still valid.
	thBoundary := crypto.HashToken("actrl_pair_boundary")
	if err := s.CreatePairingToken(thBoundary, 2000); err != nil {
		t.Fatalf("CreatePairingToken boundary: %v", err)
	}
	if ok, err := s.ConsumePairingToken(thBoundary, 2000); err != nil || !ok {
		t.Fatalf("boundary ConsumePairingToken expected true, got ok=%v err=%v", ok, err)
	}

	// Expired token (now > expires_at) fails and cannot be consumed.
	thExpired := crypto.HashToken("actrl_pair_expired")
	if err := s.CreatePairingToken(thExpired, 2000); err != nil {
		t.Fatalf("CreatePairingToken expired: %v", err)
	}
	if ok, err := s.ConsumePairingToken(thExpired, 2001); err != nil || ok {
		t.Fatalf("expired ConsumePairingToken must fail, got ok=%v err=%v", ok, err)
	}

	// Concurrent consume: exactly one goroutine succeeds.
	thConc := crypto.HashToken("actrl_pair_concurrent")
	if err := s.CreatePairingToken(thConc, 5000); err != nil {
		t.Fatalf("CreatePairingToken concurrent: %v", err)
	}
	var wins atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok, cErr := s.ConsumePairingToken(thConc, 4000)
			if cErr != nil {
				t.Errorf("concurrent ConsumePairingToken error: %v", cErr)
				return
			}
			if ok {
				wins.Add(1)
			}
		}()
	}
	wg.Wait()
	if got := wins.Load(); got != 1 {
		t.Fatalf("expected exactly 1 concurrent pairing token win, got %d", got)
	}
}

func TestClientDeviceLifecycle(t *testing.T) {
	s := openTestStore(t)

	// Unknown device lookups.
	if dev, err := s.GetDeviceByRefreshHash("nonexistent"); err != nil || dev != nil {
		t.Fatalf("GetDeviceByRefreshHash unknown: got (%v, %v)", dev, err)
	}
	if active, err := s.IsDeviceActive("nonexistent"); err != nil || active {
		t.Fatalf("IsDeviceActive unknown: got (%v, %v)", active, err)
	}

	h1 := crypto.HashToken("refresh-1")
	h2 := crypto.HashToken("refresh-2")
	if err := s.CreateDevice(ClientDevice{
		ID:               "dev-1",
		Label:            "MacBook",
		RefreshTokenHash: h1,
		LastIP:           "10.0.0.1",
		LastUA:           "Chrome/1",
		CreatedAt:        1000,
		LastUsedAt:       1000,
	}); err != nil {
		t.Fatalf("CreateDevice dev-1: %v", err)
	}
	if err := s.CreateDevice(ClientDevice{
		ID:               "dev-2",
		Label:            "Pixel",
		RefreshTokenHash: h2,
		LastIP:           "10.0.0.2",
		LastUA:           "Android/1",
		CreatedAt:        1100,
		LastUsedAt:       1200,
	}); err != nil {
		t.Fatalf("CreateDevice dev-2: %v", err)
	}

	dev, err := s.GetDeviceByRefreshHash(h1)
	if err != nil || dev == nil {
		t.Fatalf("GetDeviceByRefreshHash(h1): got (%v, %v)", dev, err)
	}
	if dev.ID != "dev-1" || dev.Label != "MacBook" || dev.Revoked {
		t.Fatalf("unexpected device record: %+v", dev)
	}

	active, err := s.IsDeviceActive("dev-1")
	if err != nil || !active {
		t.Fatalf("IsDeviceActive(dev-1): got (%v, %v), want (true, nil)", active, err)
	}

	// ListDevices orders by last_used_at DESC and omits refresh_token_hash.
	devs, err := s.ListDevices()
	if err != nil {
		t.Fatalf("ListDevices: %v", err)
	}
	if len(devs) != 2 || devs[0].ID != "dev-2" || devs[1].ID != "dev-1" {
		t.Fatalf("unexpected ListDevices order: %+v", devs)
	}
	if devs[0].RefreshTokenHash != "" || devs[1].RefreshTokenHash != "" {
		t.Fatalf("ListDevices should not populate RefreshTokenHash")
	}

	// Rotate refresh token for dev-1.
	h1New := crypto.HashToken("refresh-1-rotated")
	if err := s.RotateDeviceRefresh("dev-1", h1New, "10.0.0.99", "Chrome/2"); err != nil {
		t.Fatalf("RotateDeviceRefresh: %v", err)
	}
	if oldDev, err := s.GetDeviceByRefreshHash(h1); err != nil || oldDev != nil {
		t.Fatalf("old refresh hash must no longer resolve: got (%v, %v)", oldDev, err)
	}
	rotated, err := s.GetDeviceByRefreshHash(h1New)
	if err != nil || rotated == nil {
		t.Fatalf("new refresh hash must resolve: got (%v, %v)", rotated, err)
	}
	if rotated.LastIP != "10.0.0.99" || rotated.LastUA != "Chrome/2" || rotated.LastUsedAt < 1000 {
		t.Fatalf("rotated metadata not updated: %+v", rotated)
	}

	// Rotate missing device fails with ErrNotFound.
	if err := s.RotateDeviceRefresh("missing", crypto.HashToken("x"), "1.2.3.4", "UA"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RotateDeviceRefresh missing: expected ErrNotFound, got %v", err)
	}

	// Revoke dev-1; IsDeviceActive -> false; RotateDeviceRefresh -> ErrNotFound.
	if err := s.RevokeDevice("dev-1"); err != nil {
		t.Fatalf("RevokeDevice(dev-1): %v", err)
	}
	if active, err := s.IsDeviceActive("dev-1"); err != nil || active {
		t.Fatalf("IsDeviceActive after revoke: got (%v, %v), want (false, nil)", active, err)
	}
	if err := s.RotateDeviceRefresh("dev-1", crypto.HashToken("after-revoke"), "1.2.3.4", "UA"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RotateDeviceRefresh on revoked device must fail with ErrNotFound, got %v", err)
	}
	if err := s.RevokeDevice("missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RevokeDevice missing: expected ErrNotFound, got %v", err)
	}

	// RevokeAllDevices revokes remaining active devices (dev-2).
	if err := s.RevokeAllDevices(); err != nil {
		t.Fatalf("RevokeAllDevices: %v", err)
	}
	if active, err := s.IsDeviceActive("dev-2"); err != nil || active {
		t.Fatalf("dev-2 must be inactive after RevokeAllDevices, got (%v, %v)", active, err)
	}
	// Calling RevokeAllDevices when none are active succeeds cleanly.
	if err := s.RevokeAllDevices(); err != nil {
		t.Fatalf("second RevokeAllDevices: %v", err)
	}
}

func TestMachineLifecycle(t *testing.T) {
	s := openTestStore(t)

	if m, err := s.GetMachine("missing"); err != nil || m != nil {
		t.Fatalf("GetMachine missing: got (%v, %v)", m, err)
	}

	if err := s.RegisterMachine(MachineRecord{
		ID:         "m-b",
		Name:       "beta-box",
		OS:         "linux",
		PubKey:     "pub-b",
		LastSeenAt: 100,
	}); err != nil {
		t.Fatalf("RegisterMachine m-b: %v", err)
	}
	if err := s.RegisterMachine(MachineRecord{
		ID:         "m-a",
		Name:       "alpha-box",
		OS:         "darwin",
		PubKey:     "pub-a",
		LastSeenAt: 200,
	}); err != nil {
		t.Fatalf("RegisterMachine m-a: %v", err)
	}

	got, err := s.GetMachine("m-a")
	if err != nil || got == nil {
		t.Fatalf("GetMachine m-a: got (%v, %v)", got, err)
	}
	if got.Name != "alpha-box" || got.OS != "darwin" || got.PubKey != "pub-a" || got.Revoked {
		t.Fatalf("unexpected machine: %+v", got)
	}

	// ListMachines sorted by name ASC.
	list, err := s.ListMachines()
	if err != nil {
		t.Fatalf("ListMachines: %v", err)
	}
	if len(list) != 2 || list[0].ID != "m-a" || list[1].ID != "m-b" {
		t.Fatalf("unexpected ListMachines: %+v", list)
	}

	// TouchMachine updates last_seen_at.
	if err := s.TouchMachine("m-a", 999); err != nil {
		t.Fatalf("TouchMachine: %v", err)
	}
	got, err = s.GetMachine("m-a")
	if err != nil || got == nil || got.LastSeenAt != 999 {
		t.Fatalf("TouchMachine did not update last_seen_at: %+v, err=%v", got, err)
	}
	if err := s.TouchMachine("missing", 1000); !errors.Is(err, ErrNotFound) {
		t.Fatalf("TouchMachine missing: expected ErrNotFound, got %v", err)
	}

	// RevokeMachine excludes machine from ListMachines and rejects TouchMachine.
	if err := s.RevokeMachine("m-a"); err != nil {
		t.Fatalf("RevokeMachine: %v", err)
	}
	if err := s.RevokeMachine("missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RevokeMachine missing: expected ErrNotFound, got %v", err)
	}
	got, err = s.GetMachine("m-a")
	if err != nil || got == nil || !got.Revoked {
		t.Fatalf("expected m-a to be marked revoked, got (%+v, %v)", got, err)
	}
	if err := s.TouchMachine("m-a", 1234); !errors.Is(err, ErrNotFound) {
		t.Fatalf("TouchMachine on revoked machine must fail with ErrNotFound, got %v", err)
	}

	list, err = s.ListMachines()
	if err != nil {
		t.Fatalf("ListMachines after revoke: %v", err)
	}
	if len(list) != 1 || list[0].ID != "m-b" {
		t.Fatalf("revoked machine must be excluded from ListMachines: %+v", list)
	}
}

func TestNotifiersSaveUpsertAndListEnabled(t *testing.T) {
	s := openTestStore(t)

	if err := s.SaveNotifier(NotifierRecord{
		ID:         "n1",
		Kind:       "ntfy",
		Name:       "Primary Ntfy",
		ConfigJSON: `{"url":"https://ntfy.example/topic"}`,
		Enabled:    true,
	}); err != nil {
		t.Fatalf("SaveNotifier n1: %v", err)
	}
	if err := s.SaveNotifier(NotifierRecord{
		ID:         "n2",
		Kind:       "webhook",
		Name:       "Disabled Hook",
		ConfigJSON: `{"url":"https://hook.example"}`,
		Enabled:    false,
	}); err != nil {
		t.Fatalf("SaveNotifier n2: %v", err)
	}

	enabled, err := s.ListEnabledNotifiers()
	if err != nil {
		t.Fatalf("ListEnabledNotifiers: %v", err)
	}
	if len(enabled) != 1 || enabled[0].ID != "n1" || !enabled[0].Enabled {
		t.Fatalf("expected only n1 enabled, got %+v", enabled)
	}

	// Upsert n1 to disabled and n2 to enabled with updated config.
	if err := s.SaveNotifier(NotifierRecord{
		ID:         "n1",
		Kind:       "ntfy",
		Name:       "Primary Ntfy",
		ConfigJSON: `{"url":"https://ntfy.example/topic"}`,
		Enabled:    false,
	}); err != nil {
		t.Fatalf("upsert n1: %v", err)
	}
	if err := s.SaveNotifier(NotifierRecord{
		ID:         "n2",
		Kind:       "bark",
		Name:       "Phone Bark",
		ConfigJSON: `{"url":"https://bark.example/key"}`,
		Enabled:    true,
	}); err != nil {
		t.Fatalf("upsert n2: %v", err)
	}

	enabled, err = s.ListEnabledNotifiers()
	if err != nil {
		t.Fatalf("ListEnabledNotifiers after upsert: %v", err)
	}
	if len(enabled) != 1 || enabled[0].ID != "n2" || enabled[0].Kind != "bark" || enabled[0].Name != "Phone Bark" {
		t.Fatalf("unexpected enabled notifiers after upsert: %+v", enabled)
	}
}

func TestAppendAudit(t *testing.T) {
	s := openTestStore(t)

	if err := s.AppendAudit("", "login", "detail", "127.0.0.1"); err == nil {
		t.Fatalf("expected error for empty audit actor")
	}
	if err := s.AppendAudit("owner", "", "detail", "127.0.0.1"); err == nil {
		t.Fatalf("expected error for empty audit event")
	}

	if err := s.AppendAudit("owner", "login_success", "device=Pixel", "10.0.0.5"); err != nil {
		t.Fatalf("AppendAudit 1: %v", err)
	}
	if err := s.AppendAudit("machine:m1", "machine_enrolled", "name=box", "10.0.0.6"); err != nil {
		t.Fatalf("AppendAudit 2: %v", err)
	}

	rows, err := s.db.Query(`SELECT id, actor, event, detail, ip, created_at FROM audit_logs ORDER BY id ASC`)
	if err != nil {
		t.Fatalf("query audit_logs: %v", err)
	}
	defer rows.Close()

	type row struct {
		id        int64
		actor     string
		event     string
		detail    string
		ip        string
		createdAt int64
	}
	var got []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.id, &r.actor, &r.event, &r.detail, &r.ip, &r.createdAt); err != nil {
			t.Fatalf("scan audit row: %v", err)
		}
		got = append(got, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("audit rows err: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("expected 2 audit rows, got %d", len(got))
	}
	if got[0].id != 1 || got[0].actor != "owner" || got[0].event != "login_success" || got[0].detail != "device=Pixel" || got[0].ip != "10.0.0.5" || got[0].createdAt <= 0 {
		t.Fatalf("unexpected first audit row: %+v", got[0])
	}
	if got[1].id != 2 || got[1].actor != "machine:m1" || got[1].event != "machine_enrolled" || got[1].detail != "name=box" || got[1].ip != "10.0.0.6" || got[1].createdAt <= 0 {
		t.Fatalf("unexpected second audit row: %+v", got[1])
	}
}

func TestHubSettingsRoundTripOverwriteAndValidation(t *testing.T) {
	s := openTestStore(t)

	// Missing and empty keys return found=false without error.
	if val, ts, found, err := s.GetHubSetting("network_accel"); err != nil || found || val != "" || ts != 0 {
		t.Fatalf("GetHubSetting missing: got (%q, %d, %v, %v), want (\"\", 0, false, nil)", val, ts, found, err)
	}
	if val, ts, found, err := s.GetHubSetting("   "); err != nil || found || val != "" || ts != 0 {
		t.Fatalf("GetHubSetting empty: got (%q, %d, %v, %v), want (\"\", 0, false, nil)", val, ts, found, err)
	}

	// Reject empty key and empty/invalid JSON.
	if err := s.SetHubSetting("", `{"mode":"direct"}`, 100); err == nil {
		t.Fatalf("expected error for empty hub setting key")
	}
	if err := s.SetHubSetting("   ", `{"mode":"direct"}`, 100); err == nil {
		t.Fatalf("expected error for whitespace hub setting key")
	}
	if err := s.SetHubSetting("network_accel", "", 100); err == nil {
		t.Fatalf("expected error for empty hub setting JSON")
	}
	if err := s.SetHubSetting("network_accel", "{not-json", 100); err == nil {
		t.Fatalf("expected error for invalid hub setting JSON")
	}
	if err := s.SetHubSetting("network_accel", `{"mode":"direct"} trailing`, 100); err == nil {
		t.Fatalf("expected error for trailing non-JSON data")
	}

	// Round-trip insert and read.
	firstVal := `{"mode":"proxy","proxy_url":"http://127.0.0.1:17890"}`
	if err := s.SetHubSetting("network_accel", firstVal, 1700000100); err != nil {
		t.Fatalf("SetHubSetting initial: %v", err)
	}
	gotVal, gotTS, found, err := s.GetHubSetting("network_accel")
	if err != nil || !found {
		t.Fatalf("GetHubSetting after insert: got (%q, %d, %v, %v)", gotVal, gotTS, found, err)
	}
	if gotVal != firstVal || gotTS != 1700000100 {
		t.Fatalf("GetHubSetting mismatch: got (%q, %d), want (%q, %d)", gotVal, gotTS, firstVal, 1700000100)
	}

	// Overwrite updates value_json and updated_at cleanly.
	secondVal := `{"mode":"mirror","mirror_url":"https://ghproxy.example.com"}`
	if err := s.SetHubSetting("network_accel", secondVal, 1700000200); err != nil {
		t.Fatalf("SetHubSetting overwrite: %v", err)
	}
	gotVal, gotTS, found, err = s.GetHubSetting("network_accel")
	if err != nil || !found {
		t.Fatalf("GetHubSetting after overwrite: got (%q, %d, %v, %v)", gotVal, gotTS, found, err)
	}
	if gotVal != secondVal || gotTS != 1700000200 {
		t.Fatalf("GetHubSetting overwrite mismatch: got (%q, %d), want (%q, %d)", gotVal, gotTS, secondVal, 1700000200)
	}
}

func TestHubStoreEnforcesSynchronousFullAndForeignKeys(t *testing.T) {
	s := openTestStore(t)

	var syncMode int
	if err := s.db.QueryRow(`PRAGMA synchronous`).Scan(&syncMode); err != nil {
		t.Fatalf("PRAGMA synchronous: %v", err)
	}
	if syncMode != 2 { // FULL = 2
		t.Fatalf("security invariant [S3-1]: hub.db MUST maintain synchronous=FULL (2), got %d", syncMode)
	}

	var fk int
	if err := s.db.QueryRow(`PRAGMA foreign_keys`).Scan(&fk); err != nil {
		t.Fatalf("PRAGMA foreign_keys: %v", err)
	}
	if fk != 1 {
		t.Fatalf("expected hub.db foreign_keys=ON (1), got %d", fk)
	}
}

func TestOpenRejectsSymlinkSidecarsAndRestrictsWAL(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink sidecar test uses Unix os.Symlink")
	}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		t.Run("rejects_symlink_"+suffix, func(t *testing.T) {
			dir := t.TempDir()
			dbPath := filepath.Join(dir, "hub.db")
			decoy := filepath.Join(dir, "decoy.txt")
			if err := os.WriteFile(decoy, []byte("x"), 0o600); err != nil {
				t.Fatalf("WriteFile decoy: %v", err)
			}
			if err := os.Symlink(decoy, dbPath+suffix); err != nil {
				t.Fatalf("Symlink %s: %v", suffix, err)
			}
			if s, err := Open(dbPath); err == nil {
				_ = s.Close()
				t.Fatalf("expected Open to reject symlink sidecar %s", suffix)
			}
		})
	}

	// Newly opened DB restricts created WAL/SHM sidecars to 0600 on Unix.
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "hub.db")
	s, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer s.Close()
	for _, suffix := range []string{"-wal", "-shm"} {
		if info, err := os.Stat(dbPath + suffix); err == nil {
			if perm := info.Mode().Perm(); perm != 0o600 {
				t.Fatalf("expected %s mode 0600, got %04o", suffix, perm)
			}
		}
	}
}

func TestPrunePairingTokens(t *testing.T) {
	s := openTestStore(t)

	usedHash := crypto.HashToken("actrl_pair_used")
	expiredHash := crypto.HashToken("actrl_pair_expired")
	boundaryHash := crypto.HashToken("actrl_pair_boundary")
	activeHash := crypto.HashToken("actrl_pair_active")

	if err := s.CreatePairingToken(usedHash, 2000); err != nil {
		t.Fatalf("CreatePairingToken used: %v", err)
	}
	if ok, err := s.ConsumePairingToken(usedHash, 1500); err != nil || !ok {
		t.Fatalf("ConsumePairingToken used: got (%v, %v)", ok, err)
	}
	if err := s.CreatePairingToken(expiredHash, 1499); err != nil {
		t.Fatalf("CreatePairingToken expired: %v", err)
	}
	if err := s.CreatePairingToken(boundaryHash, 1500); err != nil {
		t.Fatalf("CreatePairingToken boundary: %v", err)
	}
	if err := s.CreatePairingToken(activeHash, 1600); err != nil {
		t.Fatalf("CreatePairingToken active: %v", err)
	}

	deleted, err := s.PrunePairingTokens(1500)
	if err != nil {
		t.Fatalf("PrunePairingTokens: %v", err)
	}
	if deleted != 2 {
		t.Fatalf("PrunePairingTokens deleted = %d, want 2", deleted)
	}

	// Boundary and active tokens must remain intact and consumable once.
	if ok, err := s.ConsumePairingToken(boundaryHash, 1500); err != nil || !ok {
		t.Fatalf("boundary token should remain consumable after prune, got (%v, %v)", ok, err)
	}
	if ok, err := s.ConsumePairingToken(activeHash, 1500); err != nil || !ok {
		t.Fatalf("active token should remain consumable after prune, got (%v, %v)", ok, err)
	}
}

func TestOpenExistingFailClosed(t *testing.T) {
	dir := t.TempDir()

	// 1. Nonexistent path fails closed and NEVER creates hub.db.
	missingPath := filepath.Join(dir, "missing.db")
	if s, err := OpenExisting(missingPath); err == nil {
		_ = s.Close()
		t.Fatalf("expected OpenExisting on missing file to fail")
	}
	if _, err := os.Lstat(missingPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("OpenExisting must not create missing db file, stat err=%v", err)
	}

	// 2. Empty 0-byte file fails closed.
	emptyPath := filepath.Join(dir, "empty.db")
	if err := os.WriteFile(emptyPath, nil, 0o600); err != nil {
		t.Fatalf("WriteFile empty: %v", err)
	}
	if s, err := OpenExisting(emptyPath); err == nil {
		_ = s.Close()
		t.Fatalf("expected OpenExisting on empty file to fail")
	}

	// 3. Directory fails closed.
	subDir := filepath.Join(dir, "adir")
	if err := os.MkdirAll(subDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if s, err := OpenExisting(subDir); err == nil {
		_ = s.Close()
		t.Fatalf("expected OpenExisting on directory to fail")
	}

	// 4. Non-file SQLite specs (:memory:, file:) fail closed.
	for _, spec := range []string{"", "   ", ":memory:", "file:test.db?mode=memory"} {
		if s, err := OpenExisting(spec); err == nil {
			_ = s.Close()
			t.Fatalf("expected OpenExisting(%q) to fail", spec)
		}
	}

	// 5. Symlink DB and symlink sidecars fail closed on Unix.
	if runtime.GOOS != "windows" {
		realPath := filepath.Join(dir, "real.db")
		s, err := Open(realPath)
		if err != nil {
			t.Fatalf("Open real: %v", err)
		}
		_ = s.Close()

		linkPath := filepath.Join(dir, "link.db")
		if err := os.Symlink(realPath, linkPath); err != nil {
			t.Fatalf("Symlink db: %v", err)
		}
		if s, err := OpenExisting(linkPath); err == nil {
			_ = s.Close()
			t.Fatalf("expected OpenExisting on symlink db to fail")
		}

		decoy := filepath.Join(dir, "decoy.txt")
		if err := os.WriteFile(decoy, []byte("x"), 0o600); err != nil {
			t.Fatalf("WriteFile decoy: %v", err)
		}
		if err := os.Symlink(decoy, realPath+"-wal"); err != nil {
			t.Fatalf("Symlink -wal: %v", err)
		}
		if s, err := OpenExisting(realPath); err == nil {
			_ = s.Close()
			t.Fatalf("expected OpenExisting with symlink -wal to fail")
		}
	}
}

func TestWALConcurrentPairingTokenWriteAndImmediateConsume(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "hub.db")

	// Simulate a live Hub process holding an open WAL store.
	hubStore, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open hubStore: %v", err)
	}
	defer hubStore.Close()

	var busyTimeout int
	if err := hubStore.db.QueryRow(`PRAGMA busy_timeout`).Scan(&busyTimeout); err != nil {
		t.Fatalf("PRAGMA busy_timeout: %v", err)
	}
	if busyTimeout != 5000 {
		t.Fatalf("busy_timeout = %d, want 5000", busyTimeout)
	}
	var journalMode string
	if err := hubStore.db.QueryRow(`PRAGMA journal_mode`).Scan(&journalMode); err != nil {
		t.Fatalf("PRAGMA journal_mode: %v", err)
	}
	if !strings.EqualFold(journalMode, "wal") {
		t.Fatalf("journal_mode = %q, want wal", journalMode)
	}

	if err := hubStore.InitOwner(validOwnerAuth(nil)); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}

	// Hold a brief write transaction on the live Hub connection so the second
	// store must genuinely wait via busy_timeout (set BEFORE journal_mode=WAL)
	// rather than failing immediately with SQLITE_BUSY.
	tx, err := hubStore.db.Begin()
	if err != nil {
		t.Fatalf("Begin tx on hubStore: %v", err)
	}
	if _, err := tx.Exec(
		`INSERT INTO audit_logs (actor, event, detail, ip, created_at) VALUES (?, ?, ?, ?, ?)`,
		"hub", "concurrent_write_probe", "hold_lock", "127.0.0.1", time.Now().Unix(),
	); err != nil {
		_ = tx.Rollback()
		t.Fatalf("tx insert: %v", err)
	}

	releaseDone := make(chan error, 1)
	go func() {
		time.Sleep(150 * time.Millisecond)
		releaseDone <- tx.Commit()
	}()

	// Concurrently open a second Store handle (simulating `hub pair-local`),
	// prune + write a pairing token + audit log, and close cleanly.
	now := time.Now().Unix()
	tokenHash := crypto.HashToken("actrl_pair_live_wal_concurrent")

	cliStore, err := OpenExisting(dbPath)
	if err != nil {
		_ = <-releaseDone
		t.Fatalf("OpenExisting while hubStore holds write tx: %v", err)
	}
	if _, err := cliStore.PrunePairingTokens(now); err != nil {
		_ = cliStore.Close()
		_ = <-releaseDone
		t.Fatalf("PrunePairingTokens: %v", err)
	}
	if err := cliStore.CreatePairingToken(tokenHash, now+120); err != nil {
		_ = cliStore.Close()
		_ = <-releaseDone
		t.Fatalf("CreatePairingToken: %v", err)
	}
	if err := cliStore.AppendAudit("local-cli", "local_pairing_token_issued", "ttl=120s", "127.0.0.1"); err != nil {
		_ = cliStore.Close()
		_ = <-releaseDone
		t.Fatalf("AppendAudit: %v", err)
	}
	if err := cliStore.Close(); err != nil {
		_ = <-releaseDone
		t.Fatalf("cliStore.Close: %v", err)
	}
	if commitErr := <-releaseDone; commitErr != nil {
		t.Fatalf("hubStore tx.Commit: %v", commitErr)
	}

	// Live Hub store must immediately see and consume the pairing token once,
	// and reject a replay attempt.
	ok, err := hubStore.ConsumePairingToken(tokenHash, now)
	if err != nil || !ok {
		t.Fatalf("hubStore.ConsumePairingToken first attempt: got (%v, %v), want (true, nil)", ok, err)
	}
	okReplay, err := hubStore.ConsumePairingToken(tokenHash, now)
	if err != nil || okReplay {
		t.Fatalf("hubStore.ConsumePairingToken replay: got (%v, %v), want (false, nil)", okReplay, err)
	}
}
