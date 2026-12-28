package testkit

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// ShortSocketPath returns a short Unix domain socket path under /tmp to stay
// well beneath macOS's 104-byte sun_path limit (even when $TMPDIR is long),
// and removes it on test cleanup.
func ShortSocketPath(tb testing.TB, prefix string) string {
	tb.Helper()
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	var (
		dir string
		err error
	)
	if runtime.GOOS != "windows" {
		if st, statErr := os.Stat("/tmp"); statErr == nil && st.IsDir() {
			dir, err = os.MkdirTemp("/tmp", prefix+"-")
		}
	}
	if dir == "" {
		dir, err = os.MkdirTemp("", prefix+"-")
	}
	if err != nil {
		tb.Fatalf("create short socket dir: %v", err)
	}
	tb.Cleanup(func() { _ = os.RemoveAll(dir) })
	return filepath.Join(dir, fmt.Sprintf("%s-%s.sock", prefix, hex.EncodeToString(rnd[:])))
}

// AppendLine appends a single newline-terminated line to path with 0o600 permissions.
func AppendLine(path, line string) {
	path = strings.TrimSpace(path)
	if path == "" {
		return
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	_, _ = f.WriteString(line + "\n")
	_ = f.Close()
}

// AppendJSONLine marshals v as JSON and appends it as a single line to path.
func AppendJSONLine(path string, v any) {
	path = strings.TrimSpace(path)
	if path == "" {
		return
	}
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	_, _ = f.Write(append(b, '\n'))
	_ = f.Close()
}

// LogProxyEnv captures the current process's proxy environment variables into path
// as a JSON line when path is non-empty.
func LogProxyEnv(path string) {
	path = strings.TrimSpace(path)
	if path == "" {
		return
	}
	snapshot := map[string]string{
		"HTTP_PROXY":  os.Getenv("HTTP_PROXY"),
		"http_proxy":  os.Getenv("http_proxy"),
		"HTTPS_PROXY": os.Getenv("HTTPS_PROXY"),
		"https_proxy": os.Getenv("https_proxy"),
		"ALL_PROXY":   os.Getenv("ALL_PROXY"),
		"all_proxy":   os.Getenv("all_proxy"),
		"NO_PROXY":    os.Getenv("NO_PROXY"),
		"no_proxy":    os.Getenv("no_proxy"),
	}
	AppendJSONLine(path, snapshot)
}

// WaitForFile polls until path exists or maxWait elapses. Empty path returns true immediately.
func WaitForFile(path string, maxWait time.Duration) bool {
	if strings.TrimSpace(path) == "" {
		return true
	}
	deadline := time.Now().Add(maxWait)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return false
}

// WriteFakeWrapper writes an executable shell wrapper invoking the current Go test
// binary with -test.run=^<testName>$ and the supplied environment variables.
func WriteFakeWrapper(tb testing.TB, dir, name string, env map[string]string, testName string) string {
	tb.Helper()
	if runtime.GOOS == "windows" {
		tb.Skip("POSIX fake wrapper scripts are not supported on Windows")
	}
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var b strings.Builder
	b.WriteString("#!/bin/sh\n")
	for _, k := range keys {
		b.WriteString("export ")
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(shellSingleQuote(env[k]))
		b.WriteByte('\n')
	}
	b.WriteString("exec ")
	b.WriteString(shellSingleQuote(os.Args[0]))
	b.WriteString(" -test.run=")
	b.WriteString(shellSingleQuote("^" + testName + "$"))
	b.WriteString(" -- \"$@\"\n")

	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(b.String()), 0o755); err != nil {
		tb.Fatalf("write fake wrapper %s: %v", p, err)
	}
	return p
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// SignWriteEnvelope creates a canonical RFC 8785 Ed25519 SignedWriteEnvelope for tests.
func SignWriteEnvelope(tb testing.TB, priv ed25519.PrivateKey, machineID, action string, payload any) protocol.SignedWriteEnvelope {
	tb.Helper()
	rawPayload, err := json.Marshal(payload)
	if err != nil {
		tb.Fatalf("marshal write payload: %v", err)
	}
	var nonceRaw [12]byte
	_, _ = rand.Read(nonceRaw[:])
	env := protocol.SignedWriteEnvelope{
		ReqID:     "req-" + hex.EncodeToString(nonceRaw[:4]),
		MachineID: machineID,
		Action:    action,
		IssuedAt:  time.Now().Unix(),
		Nonce:     hex.EncodeToString(nonceRaw[:]),
		Payload:   rawPayload,
	}
	canon, err := protocol.CanonicalWriteBytes(env)
	if err != nil {
		tb.Fatalf("canonical write bytes: %v", err)
	}
	sig := ed25519.Sign(priv, canon)
	env.OwnerSig = base64.StdEncoding.EncodeToString(sig)
	return env
}
