package store

import (
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/crypto"
)

func TestMemStoreOwnerAndRecoveryCodes(t *testing.T) {
	ms := NewMemStore()
	defer ms.Close()

	if owner, err := ms.GetOwner(); err != nil || owner != nil {
		t.Fatalf("expected nil owner initially, got owner=%+v err=%v", owner, err)
	}

	pwHash, err := crypto.HashPassword("strong-passphrase-123")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}
	recHash, err := crypto.HashPassword("ABCD-1234")
	if err != nil {
		t.Fatalf("HashPassword recovery: %v", err)
	}

	ownerIn := OwnerAuth{
		PasswordHash:   pwHash,
		TOTPSecret:     "JBSWY3DPEHPK3PXP",
		VaultSalt:      []byte("0123456789abcdef"),
		OwnerPubKey:    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
		RecoveryHashes: []string{recHash},
		JWTSecret:      []byte("super-secret-jwt-key-32-bytes-ok"),
	}
	if err := ms.InitOwner(ownerIn); err != nil {
		t.Fatalf("InitOwner: %v", err)
	}
	if err := ms.InitOwner(ownerIn); !errors.Is(err, ErrOwnerAlreadyInitialized) {
		t.Fatalf("second InitOwner expected ErrOwnerAlreadyInitialized, got %v", err)
	}

	// Returned copy must be isolated from caller mutation.
	got, err := ms.GetOwner()
	if err != nil || got == nil {
		t.Fatalf("GetOwner: got=%+v err=%v", got, err)
	}
	got.VaultSalt[0] ^= 0xff
	gotAgain, _ := ms.GetOwner()
	if gotAgain.VaultSalt[0] == got.VaultSalt[0] {
		t.Fatalf("GetOwner returned aliased VaultSalt slice")
	}

	// Recovery code is single-use and case-insensitive.
	ok, err := ms.ConsumeRecoveryCode(" abcd-1234 ")
	if err != nil || !ok {
		t.Fatalf("first ConsumeRecoveryCode expected true, got ok=%v err=%v", ok, err)
	}
	ok, err = ms.ConsumeRecoveryCode("ABCD-1234")
	if err != nil || ok {
		t.Fatalf("second ConsumeRecoveryCode expected false, got ok=%v err=%v", ok, err)
	}
}

func TestMemStoreDevicesPairingMachinesNotifiersSettingsAudit(t *testing.T) {
	ms := NewMemStore()
	defer ms.Close()

	// Devices lifecycle.
	if err := ms.CreateDevice(ClientDevice{
		ID:               "dev-1",
		Label:            "Phone",
		RefreshTokenHash: "hash-1",
		LastIP:           "127.0.0.1",
		LastUA:           "HydraMobile",
		CreatedAt:        100,
		LastUsedAt:       100,
	}); err != nil {
		t.Fatalf("CreateDevice: %v", err)
	}
	if active, err := ms.IsDeviceActive("dev-1"); err != nil || !active {
		t.Fatalf("IsDeviceActive expected true, got active=%v err=%v", active, err)
	}
	if err := ms.RotateDeviceRefresh("dev-1", "hash-2", "127.0.0.1", "HydraMobile/2"); err != nil {
		t.Fatalf("RotateDeviceRefresh: %v", err)
	}
	if old, err := ms.GetDeviceByRefreshHash("hash-1"); err != nil || old != nil {
		t.Fatalf("old refresh hash should not resolve, got %+v err=%v", old, err)
	}
	if cur, err := ms.GetDeviceByRefreshHash("hash-2"); err != nil || cur == nil || cur.ID != "dev-1" {
		t.Fatalf("new refresh hash lookup failed: %+v err=%v", cur, err)
	}
	if err := ms.RevokeDevice("dev-1"); err != nil {
		t.Fatalf("RevokeDevice: %v", err)
	}
	if active, err := ms.IsDeviceActive("dev-1"); err != nil || active {
		t.Fatalf("revoked device must not be active")
	}
	if err := ms.RotateDeviceRefresh("dev-1", "hash-3", "127.0.0.1", "UA"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("rotating revoked device expected ErrNotFound, got %v", err)
	}

	// Pairing tokens with expires_at == now boundary.
	if err := ms.CreatePairingToken("tok-exact", 500); err != nil {
		t.Fatalf("CreatePairingToken exact: %v", err)
	}
	if err := ms.CreatePairingToken("tok-expired", 499); err != nil {
		t.Fatalf("CreatePairingToken expired: %v", err)
	}
	if pruned, err := ms.PrunePairingTokens(500); err != nil || pruned != 1 {
		t.Fatalf("PrunePairingTokens(500) expected 1, got pruned=%d err=%v", pruned, err)
	}
	if ok, err := ms.ConsumePairingToken("tok-exact", 500); err != nil || !ok {
		t.Fatalf("ConsumePairingToken at exact boundary expected true, got ok=%v err=%v", ok, err)
	}
	if ok, err := ms.ConsumePairingToken("tok-exact", 500); err != nil || ok {
		t.Fatalf("replaying consumed pairing token expected false")
	}

	// Machines lifecycle.
	if err := ms.RegisterMachine(MachineRecord{
		ID:         "m-1",
		Name:       "Studio",
		OS:         "darwin",
		PubKey:     "pub-1",
		LastSeenAt: 10,
	}); err != nil {
		t.Fatalf("RegisterMachine: %v", err)
	}
	if err := ms.TouchMachine("m-1", 20); err != nil {
		t.Fatalf("TouchMachine: %v", err)
	}
	if err := ms.UpdateMachineName("m-1", "Studio Pro"); err != nil {
		t.Fatalf("UpdateMachineName: %v", err)
	}
	list, err := ms.ListMachines()
	if err != nil || len(list) != 1 || list[0].Name != "Studio Pro" || list[0].LastSeenAt != 20 {
		t.Fatalf("unexpected ListMachines: %+v err=%v", list, err)
	}
	if err := ms.RevokeMachine("m-1"); err != nil {
		t.Fatalf("RevokeMachine: %v", err)
	}
	if list, _ := ms.ListMachines(); len(list) != 0 {
		t.Fatalf("revoked machine should be hidden from ListMachines, got %+v", list)
	}

	// Notifiers.
	if err := ms.SaveNotifier(NotifierRecord{ID: "n1", Kind: "ntfy", Name: "A", ConfigJSON: `{"endpoint":"https://ntfy.sh/a"}`, Enabled: true}); err != nil {
		t.Fatalf("SaveNotifier n1: %v", err)
	}
	if err := ms.SaveNotifier(NotifierRecord{ID: "n2", Kind: "bark", Name: "B", ConfigJSON: `{"endpoint":"https://api.day.app/b"}`, Enabled: false}); err != nil {
		t.Fatalf("SaveNotifier n2: %v", err)
	}
	if enabled, err := ms.ListEnabledNotifiers(); err != nil || len(enabled) != 1 || enabled[0].ID != "n1" {
		t.Fatalf("unexpected ListEnabledNotifiers: %+v err=%v", enabled, err)
	}

	// Hub settings.
	if err := ms.SetHubSetting("network_accel", `{"mode":"direct"}`, 123); err != nil {
		t.Fatalf("SetHubSetting: %v", err)
	}
	if err := ms.SetHubSetting("network_accel", `not-json`, 124); err == nil {
		t.Fatalf("invalid JSON setting must fail")
	}
	val, ts, found, err := ms.GetHubSetting("network_accel")
	if err != nil || !found || val != `{"mode":"direct"}` || ts != 123 {
		t.Fatalf("unexpected GetHubSetting: val=%q ts=%d found=%v err=%v", val, ts, found, err)
	}

	// Audit ring buffer stays strictly bounded under concurrent writes.
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 100; i++ {
				_ = ms.AppendAudit("owner", "test_event", fmt.Sprintf("g=%d i=%d", id, i), "127.0.0.1")
			}
		}(g)
	}
	wg.Wait()
	if logs := ms.AuditLogs(); len(logs) != maxInMemoryAuditLogs {
		t.Fatalf("expected audit ring buffer capped at %d, got %d", maxInMemoryAuditLogs, len(logs))
	}
}
