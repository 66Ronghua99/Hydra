//go:build windows

package discovery

import "golang.org/x/sys/windows"

func setMulticastSendSockOpts(fd uintptr, _ int, addr4 [4]byte) error {
	h := windows.Handle(fd)
	if err := windows.SetsockoptInet4Addr(h, windows.IPPROTO_IP, windows.IP_MULTICAST_IF, addr4); err != nil {
		return err
	}
	_ = windows.SetsockoptInt(h, windows.IPPROTO_IP, windows.IP_MULTICAST_TTL, 255)
	return nil
}
