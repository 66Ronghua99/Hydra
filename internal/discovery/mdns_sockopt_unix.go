//go:build unix && !darwin

package discovery

import "golang.org/x/sys/unix"

func setMulticastSendSockOpts(fd uintptr, _ int, addr4 [4]byte) error {
	if err := unix.SetsockoptInet4Addr(int(fd), unix.IPPROTO_IP, unix.IP_MULTICAST_IF, addr4); err != nil {
		return err
	}
	_ = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_MULTICAST_TTL, 255)
	return nil
}
