package accounts

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestWindowsAccountsCodexWorksAndAgyDegradesGracefully(t *testing.T) {
	ctx := context.Background()

	// 1. CodexDriver file-based credential store works cleanly cross-platform.
	codexHome := filepath.Join(t.TempDir(), ".codex")
	codexDrv := NewCodexDriver(CodexDriverOptions{CodexHome: codexHome})
	if !codexDrv.Supported() {
		t.Fatalf("expected CodexDriver.Supported() == true")
	}
	payload := CredentialPayload{
		Format: StorageFormatFile,
		Data:   []byte(`{"auth_mode":"api_key","OPENAI_API_KEY":"sk-test-1234"}`),
	}
	if err := codexDrv.WriteActive(ctx, payload); err != nil {
		t.Fatalf("CodexDriver.WriteActive: %v", err)
	}
	got, err := codexDrv.ReadActive(ctx)
	if err != nil || got == nil || string(got.Data) != string(payload.Data) {
		t.Fatalf("CodexDriver.ReadActive = (%+v, %v)", got, err)
	}
	if err := codexDrv.ClearActive(ctx); err != nil {
		t.Fatalf("CodexDriver.ClearActive: %v", err)
	}

	// 2. AgyDriver with unsupportedAgyBackend (Windows default) degrades gracefully without panic.
	agyDrv := NewAgyDriver(AgyDriverOptions{Backend: unsupportedAgyBackend{}})
	if agyDrv.Supported() {
		t.Fatalf("expected AgyDriver on unsupported backend to report Supported() == false")
	}
	if agyDrv.Warning(ctx) == "" {
		t.Fatalf("expected non-empty graceful warning for unsupported AgyDriver")
	}
	if active, err := agyDrv.ReadActive(ctx); err != nil || active != nil {
		t.Fatalf("expected nil, nil on ReadActive for unsupported backend, got (%+v, %v)", active, err)
	}
	if err := agyDrv.WriteActive(ctx, payload); !errors.Is(err, ErrUnsupportedCLI) {
		t.Fatalf("expected ErrUnsupportedCLI on WriteActive, got %v", err)
	}
	if err := agyDrv.ClearActive(ctx); err != nil {
		t.Fatalf("expected nil on ClearActive for unsupported backend, got %v", err)
	}
}
