//go:build darwin

package udsauth

import (
	"fmt"
	"net"

	"golang.org/x/sys/unix"
)

// PeerUID returns the kernel-verified effective UID of the peer connected to conn.
func PeerUID(conn net.Conn) (int, error) {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return -1, fmt.Errorf("expected unix connection, got %T", conn)
	}
	rawConn, err := uc.SyscallConn()
	if err != nil {
		return -1, fmt.Errorf("get unix syscall conn: %w", err)
	}
	var cred *unix.Xucred
	var sockErr error
	if ctrlErr := rawConn.Control(func(fd uintptr) {
		cred, sockErr = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
	}); ctrlErr != nil {
		return -1, fmt.Errorf("control unix conn: %w", ctrlErr)
	}
	if sockErr != nil {
		return -1, fmt.Errorf("getsockopt LOCAL_PEERCRED: %w", sockErr)
	}
	if cred == nil {
		return -1, fmt.Errorf("empty LOCAL_PEERCRED result")
	}
	return int(cred.Uid), nil
}
