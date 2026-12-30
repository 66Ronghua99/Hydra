//go:build darwin

package discovery

import "golang.org/x/sys/unix"

// setMulticastSendSockOpts binds an outbound IPv4 multicast UDP socket to ifIndex/addr4
// on macOS using IP_BOUND_IF + IP_MULTICAST_IF so IFSCOPE multicast routes succeed even
// when VPN/Tailscale utun interfaces are active.
func setMulticastSendSockOpts(fd uintptr, ifIndex int, addr4 [4]byte) error {
	if err := unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_BOUND_IF, ifIndex); err != nil {
		return err
	}
	if err := unix.SetsockoptInet4Addr(int(fd), unix.IPPROTO_IP, unix.IP_MULTICAST_IF, addr4); err != nil {
		return err
	}
	_ = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_MULTICAST_TTL, 255)
	return nil
}
