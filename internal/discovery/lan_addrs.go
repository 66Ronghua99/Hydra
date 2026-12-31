package discovery

import (
	"net"
	"net/netip"
	"sort"
	"strings"
)

// CollectLANIPv4Strings returns sorted non-loopback, non-link-local, non-CGNAT,
// non-virtual-bridge LAN IPv4 addresses.
func CollectLANIPv4Strings() []string {
	ips := collectLANIPv4s()
	out := make([]string, 0, len(ips))
	for _, ip := range ips {
		out = append(out, ip.String())
	}
	return out
}

type lanMulticastInterface struct {
	Iface net.Interface
	IPv4  net.IP
}

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

var virtualBridgeInterfacePrefixes = []string{
	"docker",
	"br-",
	"veth",
	"virbr",
	"cni",
	"flannel",
	"calico",
	"kube",
	"podman",
	"lxc",
	"wg",
}

// IsVirtualBridgeInterface reports whether an interface name belongs to a
// container, VM, or non-LAN virtual bridge that should not be advertised as a
// LAN peer endpoint.
func IsVirtualBridgeInterface(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	for _, prefix := range virtualBridgeInterfacePrefixes {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func isUsableLANIPv4(ip net.IP) (net.IP, bool) {
	if ip == nil {
		return nil, false
	}
	parsed, ok := netip.AddrFromSlice(ip)
	if !ok {
		return nil, false
	}
	parsed = parsed.Unmap()
	if !parsed.Is4() || parsed.IsLoopback() || parsed.IsLinkLocalUnicast() || parsed.IsMulticast() || parsed.IsUnspecified() || cgnatPrefix.Contains(parsed) {
		return nil, false
	}
	return net.ParseIP(parsed.String()).To4(), true
}

func collectLANMulticastInterfaces() []lanMulticastInterface {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []lanMulticastInterface
	for _, ifi := range ifaces {
		if ifi.Flags&net.FlagUp == 0 ||
			ifi.Flags&net.FlagMulticast == 0 ||
			ifi.Flags&net.FlagLoopback != 0 ||
			ifi.Flags&net.FlagPointToPoint != 0 ||
			IsVirtualBridgeInterface(ifi.Name) {
			continue
		}
		addrs, err := ifi.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			if v4, ok := isUsableLANIPv4(ipNet.IP); ok {
				out = append(out, lanMulticastInterface{Iface: ifi, IPv4: v4})
				break
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Iface.Index < out[j].Iface.Index
	})
	return out
}

type lanInterfaceAddrs struct {
	Name  string
	Flags net.Flags
	Addrs []net.Addr
}

func collectLANIPv4sFromInterfaces(ifaces []lanInterfaceAddrs) []net.IP {
	var out []net.IP
	seen := make(map[string]struct{})
	for _, ifi := range ifaces {
		if ifi.Flags&net.FlagUp == 0 ||
			ifi.Flags&net.FlagLoopback != 0 ||
			ifi.Flags&net.FlagPointToPoint != 0 ||
			IsVirtualBridgeInterface(ifi.Name) {
			continue
		}
		for _, a := range ifi.Addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			v4, ok := isUsableLANIPv4(ipNet.IP)
			if !ok {
				continue
			}
			s := v4.String()
			if _, dup := seen[s]; dup {
				continue
			}
			seen[s] = struct{}{}
			out = append(out, v4)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].String() < out[j].String()
	})
	return out
}

func collectLANIPv4s() []net.IP {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	entries := make([]lanInterfaceAddrs, 0, len(ifaces))
	for _, ifi := range ifaces {
		if ifi.Flags&net.FlagUp == 0 ||
			ifi.Flags&net.FlagLoopback != 0 ||
			ifi.Flags&net.FlagPointToPoint != 0 ||
			IsVirtualBridgeInterface(ifi.Name) {
			continue
		}
		addrs, err := ifi.Addrs()
		if err != nil {
			continue
		}
		entries = append(entries, lanInterfaceAddrs{
			Name:  ifi.Name,
			Flags: ifi.Flags,
			Addrs: addrs,
		})
	}
	return collectLANIPv4sFromInterfaces(entries)
}

func collectLANOrLoopbackIPv4s() []net.IP {
	// In explicit sandbox loopback testing, advertise 127.0.0.1 directly alongside any
	// usable LAN IPv4 so single-host loopback peer listeners remain reachable.
	out := []net.IP{net.IPv4(127, 0, 0, 1)}
	out = append(out, collectLANIPv4s()...)
	return out
}

func findLoopbackMulticastInterface() (lanMulticastInterface, bool) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return lanMulticastInterface{}, false
	}
	for _, ifi := range ifaces {
		if ifi.Flags&net.FlagUp == 0 || ifi.Flags&net.FlagLoopback == 0 {
			continue
		}
		return lanMulticastInterface{Iface: ifi, IPv4: net.IPv4(127, 0, 0, 1)}, true
	}
	return lanMulticastInterface{}, false
}

// ValidateSandboxMDNSTestAddr validates an explicit sandbox-only mDNS loopback
// override (`127.0.0.1:<port>` with port != 0). Rejects any non-loopback address.
func ValidateSandboxMDNSTestAddr(raw string) (string, bool) {
	ap, err := netip.ParseAddrPort(strings.TrimSpace(raw))
	if err != nil || !ap.Addr().Is4() || !ap.Addr().IsLoopback() || ap.Port() == 0 {
		return "", false
	}
	return ap.String(), true
}
