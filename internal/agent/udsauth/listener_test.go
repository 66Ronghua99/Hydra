package udsauth

import (
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestWrapListenerSameUIDAllowedAndMismatchRejected(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "hua-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer os.RemoveAll(dir)

	// 1. Default VerifySameUID allows current UID connection over real Unix socket.
	sockOK := filepath.Join(dir, "ok.sock")
	rawLn, err := net.Listen("unix", sockOK)
	if err != nil {
		t.Fatalf("net.Listen: %v", err)
	}
	ln := WrapListener(rawLn, nil)
	defer ln.Close()

	errCh := make(chan error, 1)
	go func() {
		c, aErr := ln.Accept()
		if aErr != nil {
			errCh <- aErr
			return
		}
		_, _ = c.Write([]byte("pong"))
		_ = c.Close()
		errCh <- nil
	}()

	cli, err := net.Dial("unix", sockOK)
	if err != nil {
		t.Fatalf("net.Dial ok: %v", err)
	}
	_ = cli.SetReadDeadline(time.Now().Add(2 * time.Second))
	got, err := io.ReadAll(cli)
	_ = cli.Close()
	if err != nil || string(got) != "pong" {
		t.Fatalf("expected pong from same-UID peer, got (%q, %v)", string(got), err)
	}
	if aErr := <-errCh; aErr != nil {
		t.Fatalf("accept err: %v", aErr)
	}

	// 2. Mismatched expected UID rejects the peer immediately and never yields it from Accept().
	sockBad := filepath.Join(dir, "bad.sock")
	rawBadLn, err := net.Listen("unix", sockBad)
	if err != nil {
		t.Fatalf("net.Listen bad: %v", err)
	}
	var rejected atomic.Int32
	badLn := WrapListener(rawBadLn, func(conn net.Conn) error {
		err := VerifyPeerUID(conn, os.Getuid()+1)
		if err != nil {
			rejected.Add(1)
		}
		return err
	})
	defer badLn.Close()

	acceptedCh := make(chan net.Conn, 1)
	go func() {
		c, aErr := badLn.Accept()
		if aErr == nil {
			acceptedCh <- c
		}
	}()

	badCli, err := net.Dial("unix", sockBad)
	if err != nil {
		t.Fatalf("net.Dial bad: %v", err)
	}
	_ = badCli.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, 16)
	n, readErr := badCli.Read(buf)
	_ = badCli.Close()
	if n != 0 || readErr == nil {
		t.Fatalf("expected peer with mismatched UID to be closed immediately, got n=%d err=%v", n, readErr)
	}
	if rejected.Load() != 1 {
		t.Fatalf("expected 1 rejection, got %d", rejected.Load())
	}
	select {
	case c := <-acceptedCh:
		_ = c.Close()
		t.Fatalf("rejected peer connection must never be returned by Accept()")
	default:
	}

	// 3. Non-Unix connection fails closed.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	if err := VerifySameUID(c1); err == nil {
		t.Fatalf("expected non-Unix conn to fail VerifySameUID")
	}
	if _, err := PeerUID(c1); err == nil || fmt.Sprint(err) == "" {
		t.Fatalf("expected non-Unix conn to fail PeerUID")
	}
}
