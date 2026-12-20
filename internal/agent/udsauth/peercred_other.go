//go:build !darwin && !linux

package udsauth

import (
	"fmt"
	"net"
)

// PeerUID fails closed on platforms without SO_PEERCRED / LOCAL_PEERCRED support.
func PeerUID(_ net.Conn) (int, error) {
	return -1, fmt.Errorf("unix peer UID verification is not supported on this platform")
}
