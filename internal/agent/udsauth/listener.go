package udsauth

import (
	"fmt"
	"net"
	"os"
)

// PeerVerifier validates an accepted Unix socket connection before it reaches higher layers.
type PeerVerifier func(conn net.Conn) error

// VerifyPeerUID verifies that conn's kernel-reported peer UID equals expectedUID.
func VerifyPeerUID(conn net.Conn, expectedUID int) error {
	uid, err := PeerUID(conn)
	if err != nil {
		return err
	}
	if uid != expectedUID {
		return fmt.Errorf("unix peer UID mismatch: got %d, want %d", uid, expectedUID)
	}
	return nil
}

// VerifySameUID verifies that conn's kernel-reported peer UID matches os.Getuid().
func VerifySameUID(conn net.Conn) error {
	return VerifyPeerUID(conn, os.Getuid())
}

type verifiedListener struct {
	net.Listener
	verify PeerVerifier
}

// WrapListener wraps ln so every accepted connection must pass verify (defaulting to
// VerifySameUID). Rejected connections are immediately closed and never returned to Accept().
func WrapListener(ln net.Listener, verify PeerVerifier) net.Listener {
	if verify == nil {
		verify = VerifySameUID
	}
	return &verifiedListener{
		Listener: ln,
		verify:   verify,
	}
}

func (l *verifiedListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if err := l.verify(conn); err != nil {
			_ = conn.Close()
			continue
		}
		return conn, nil
	}
}
