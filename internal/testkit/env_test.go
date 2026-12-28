package testkit

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestShortSocketPathAndFileHelpers(t *testing.T) {
	if runtime.GOOS != "windows" {
		longTmp := filepath.Join(t.TempDir(), strings.Repeat("a", 80))
		if err := os.MkdirAll(longTmp, 0o700); err != nil {
			t.Fatalf("mkdir longTmp: %v", err)
		}
		t.Setenv("TMPDIR", longTmp)
	}
	sock := ShortSocketPath(t, "tk")
	if !strings.HasSuffix(sock, ".sock") {
		t.Fatalf("unexpected socket path: %q", sock)
	}
	if runtime.GOOS != "windows" && len(sock) >= 104 {
		t.Fatalf("socket path exceeds macOS sun_path limit: %d (%q)", len(sock), sock)
	}

	logPath := filepath.Join(t.TempDir(), "events.jsonl")
	AppendLine(logPath, "hello")
	AppendJSONLine(logPath, map[string]string{"k": "v"})
	if !WaitForFile(logPath, time.Second) {
		t.Fatalf("expected WaitForFile to succeed for %q", logPath)
	}
	if !WaitForFile("", time.Millisecond) {
		t.Fatalf("expected WaitForFile(\"\") to return true immediately")
	}
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("read log: %v", err)
	}
	if !strings.Contains(string(raw), "hello\n") || !strings.Contains(string(raw), `{"k":"v"}`) {
		t.Fatalf("unexpected log contents: %q", string(raw))
	}
}

func TestSignWriteEnvelope(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	env := SignWriteEnvelope(t, priv, "m-1", protocol.ActionSendPrompt, map[string]string{"text": "hi"})
	if env.MachineID != "m-1" || env.Action != protocol.ActionSendPrompt || env.OwnerSig == "" || env.Nonce == "" {
		t.Fatalf("unexpected envelope: %+v", env)
	}
	canon, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		t.Fatalf("canonical write bytes: %v", err)
	}
	sig, err := base64.StdEncoding.DecodeString(env.OwnerSig)
	if err != nil {
		t.Fatalf("decode owner sig: %v", err)
	}
	if !ed25519.Verify(pub, canon, sig) {
		t.Fatalf("ed25519 signature verification failed")
	}
}

func TestWriteFakeWrapper(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell wrapper test")
	}
	p := WriteFakeWrapper(t, t.TempDir(), "fake-cli", map[string]string{"FOO": "bar'baz"}, "TestHelperExample")
	data, err := os.ReadFile(p)
	if err != nil {
		t.Fatalf("read wrapper: %v", err)
	}
	text := string(data)
	if !strings.Contains(text, `export FOO='bar'\''baz'`) {
		t.Fatalf("expected safely single-quoted env var, got:\n%s", text)
	}
	if !strings.Contains(text, `-test.run='^TestHelperExample$'`) {
		t.Fatalf("expected -test.run invocation, got:\n%s", text)
	}
}
