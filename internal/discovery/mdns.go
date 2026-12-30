package discovery

import (
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultMDNSMulticastAddr = "224.0.0.251:5353"
	mdnsDefaultTTLSec        = 120
	mdnsDefaultBrowseTimeout = 1500 * time.Millisecond
	maxMDNSEntries           = 64
	maxAddrsPerEntry         = 8
)

// MDNSAdvertiserInfo carries strictly non-sensitive metadata published in LAN mDNS TXT/SRV records.
type MDNSAdvertiserInfo struct {
	MachineID string
	Name      string
	OS        string
	Arch      string
	Version   string
	Port      int
}

// MDNSEntry represents a peer discovered over LAN mDNS (_hydra-peer._tcp).
type MDNSEntry struct {
	MachineID string
	Name      string
	OS        string
	Arch      string
	Version   string
	Port      int
	Addresses []string
}

// MDNSAdvertiserOptions configures optional mDNS transport overrides (primarily for isolated tests).
type MDNSAdvertiserOptions struct {
	// ListenAddr overrides the default multicast address (e.g., "127.0.0.1:0" in unit tests).
	ListenAddr string
	// LocalIPsFn overrides LAN IPv4 discovery for deterministic tests.
	LocalIPsFn func() []net.IP
	// AllowLoopback allows loopback (127.0.0.1) advertisement for isolated sandbox/E2E tests.
	// Never enabled in production.
	AllowLoopback bool
}

// MDNSAdvertiser responds to LAN mDNS queries for _hydra-peer._tcp.local. and
// supports dynamic SetEnabled toggling with zero goroutine leaks on Close.
type MDNSAdvertiser struct {
	info          MDNSAdvertiserInfo
	listenAddr    string
	localIPsFn    func() []net.IP
	allowLoopback bool

	// opMu serializes socket start/stop/close lifecycle transitions so concurrent
	// SetEnabled/Start/Close calls always converge to the latest desired state
	// without WaitGroup reuse races or lost wakeups.
	opMu sync.Mutex

	mu           sync.Mutex
	enabled      bool
	closed       bool
	conns        []net.PacketConn
	target       *net.UDPAddr
	done         chan struct{}
	stopCtxWatch func() bool
}

// NewMDNSAdvertiser constructs a LAN mDNS advertiser for _hydra-peer._tcp.
func NewMDNSAdvertiser(info MDNSAdvertiserInfo, opts ...MDNSAdvertiserOptions) *MDNSAdvertiser {
	var o MDNSAdvertiserOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	ipFn := o.LocalIPsFn
	if ipFn == nil {
		if o.AllowLoopback {
			ipFn = collectLANOrLoopbackIPv4s
		} else {
			ipFn = collectLANIPv4s
		}
	}
	if info.Port <= 0 {
		info.Port = DefaultPeerPort
	}
	return &MDNSAdvertiser{
		info:          info,
		listenAddr:    strings.TrimSpace(o.ListenAddr),
		localIPsFn:    ipFn,
		allowLoopback: o.AllowLoopback,
	}
}

// BindContext binds the advertiser's lifecycle to ctx so that cancelling ctx
// deterministically closes the advertiser even if it started with discoverable=false
// and was later enabled via SetEnabled(true). Safe to call multiple times.
func (a *MDNSAdvertiser) BindContext(ctx context.Context) {
	if a == nil || ctx == nil {
		return
	}
	a.mu.Lock()
	if a.closed || a.stopCtxWatch != nil {
		a.mu.Unlock()
		return
	}
	a.stopCtxWatch = context.AfterFunc(ctx, a.Close)
	a.mu.Unlock()
}

// Start binds ctx (if not already bound) and enables LAN advertising.
func (a *MDNSAdvertiser) Start(ctx context.Context) error {
	a.BindContext(ctx)
	return a.SetEnabled(true)
}

// Addr returns the bound UDP address (useful for ephemeral port unit tests).
func (a *MDNSAdvertiser) Addr() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.conns) == 0 {
		return ""
	}
	return a.conns[0].LocalAddr().String()
}

// SetEnabled dynamically toggles advertising when agent-server's discoverable flag changes.
func (a *MDNSAdvertiser) SetEnabled(enabled bool) error {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil
	}
	a.enabled = enabled
	a.mu.Unlock()

	a.opMu.Lock()
	defer a.opMu.Unlock()
	return a.reconcileLocked()
}

// Close sends a goodbye packet (TTL=0), closes the UDP socket, and waits for
// the active serve goroutine to exit cleanly.
func (a *MDNSAdvertiser) Close() {
	if a == nil {
		return
	}
	a.mu.Lock()
	a.closed = true
	a.enabled = false
	stopWatch := a.stopCtxWatch
	a.stopCtxWatch = nil
	a.mu.Unlock()

	if stopWatch != nil {
		stopWatch()
	}

	a.opMu.Lock()
	defer a.opMu.Unlock()
	a.stopSocketLocked()
}

// reconcileLocked converges the live socket state to the latest (a.enabled && !a.closed).
// Caller must hold a.opMu.
func (a *MDNSAdvertiser) reconcileLocked() error {
	a.mu.Lock()
	wantRunning := a.enabled && !a.closed
	isRunning := len(a.conns) > 0
	a.mu.Unlock()

	if wantRunning {
		if isRunning {
			return nil
		}
		conns, target, err := a.openSockets()
		if err != nil {
			return err
		}
		done := make(chan struct{})

		a.mu.Lock()
		if a.closed || !a.enabled {
			// Desired state flipped while opening sockets; tear down cleanly.
			a.mu.Unlock()
			for _, c := range conns {
				_ = c.Close()
			}
			return nil
		}
		a.conns = conns
		a.target = target
		a.done = done
		a.mu.Unlock()

		// Send initial announcement when targeting multicast.
		if target != nil && target.IP.IsMulticast() {
			for _, c := range conns {
				a.sendAnnouncement(c, target, mdnsDefaultTTLSec)
			}
		}

		var serveWG sync.WaitGroup
		serveWG.Add(len(conns))
		for _, c := range conns {
			go func(pc net.PacketConn) {
				defer serveWG.Done()
				a.serveLoop(pc)
			}(c)
		}
		go func(d chan struct{}) {
			serveWG.Wait()
			close(d)
		}(done)
		return nil
	}

	if isRunning {
		a.stopSocketLocked()
	}
	return nil
}

// stopSocketLocked tears down active sockets and waits for all serveLoop goroutines.
// Caller must hold a.opMu.
func (a *MDNSAdvertiser) stopSocketLocked() {
	a.mu.Lock()
	conns := a.conns
	target := a.target
	done := a.done
	a.conns = nil
	a.target = nil
	a.done = nil
	a.mu.Unlock()

	for _, conn := range conns {
		if target != nil && target.IP.IsMulticast() {
			a.sendAnnouncement(conn, target, 0) // RFC 6762 goodbye packet (TTL=0)
		}
		_ = conn.Close()
	}
	if done != nil {
		<-done
	}
}

func (a *MDNSAdvertiser) openSockets() ([]net.PacketConn, *net.UDPAddr, error) {
	if a.listenAddr != "" {
		pc, err := net.ListenPacket("udp4", a.listenAddr)
		if err != nil {
			return nil, nil, err
		}
		udpAddr, _ := pc.LocalAddr().(*net.UDPAddr)
		return []net.PacketConn{pc}, udpAddr, nil
	}
	mcastAddr, err := net.ResolveUDPAddr("udp4", defaultMDNSMulticastAddr)
	if err != nil {
		return nil, nil, err
	}

	lanIfaces := collectLANMulticastInterfaces()
	if a.allowLoopback {
		if lo, ok := findLoopbackMulticastInterface(); ok {
			lanIfaces = append(lanIfaces, lo)
		}
	}
	conns := make([]net.PacketConn, 0, len(lanIfaces))
	for i := range lanIfaces {
		ifi := lanIfaces[i].Iface
		conn, lerr := net.ListenMulticastUDP("udp4", &ifi, mcastAddr)
		if lerr != nil {
			continue
		}
		if berr := bindMulticastSendInterface(conn, ifi, lanIfaces[i].IPv4); berr != nil {
			_ = conn.Close()
			continue
		}
		conns = append(conns, conn)
	}
	if len(conns) > 0 {
		return conns, mcastAddr, nil
	}

	conn, err := net.ListenMulticastUDP("udp4", nil, mcastAddr)
	if err != nil {
		return nil, nil, err
	}
	return []net.PacketConn{conn}, mcastAddr, nil
}

func (a *MDNSAdvertiser) sendAnnouncement(conn net.PacketConn, dst net.Addr, ttl uint32) {
	pkt := encodeMDNSResponse(a.info, a.localIPsFn(), ttl)
	_, _ = conn.WriteTo(pkt, dst)
}

func (a *MDNSAdvertiser) serveLoop(conn net.PacketConn) {
	buf := make([]byte, 4096)
	for {
		n, src, err := conn.ReadFrom(buf)
		if err != nil {
			return
		}
		a.mu.Lock()
		active := a.enabled && !a.closed
		mcastTarget := a.target
		a.mu.Unlock()
		if !active {
			continue
		}
		isResp, questions, _, err := decodeMDNSPacket(buf[:n])
		if err != nil || isResp {
			continue
		}
		shouldReply := false
		unicastReply := false
		for _, q := range questions {
			if strings.EqualFold(q.Name, MDNSServiceName) && (q.Type == dnsTypePTR || q.Type == dnsTypeANY) {
				shouldReply = true
				if q.Class&0x8000 != 0 {
					unicastReply = true
				}
				break
			}
		}
		if !shouldReply {
			continue
		}
		pkt := encodeMDNSResponse(a.info, a.localIPsFn(), mdnsDefaultTTLSec)
		if unicastReply || mcastTarget == nil || !mcastTarget.IP.IsMulticast() {
			_, _ = conn.WriteTo(pkt, src)
		} else {
			_, _ = conn.WriteTo(pkt, mcastTarget)
		}
	}
}

// MDNSBrowser performs bounded one-shot LAN mDNS discovery for _hydra-peer._tcp.
type MDNSBrowser struct {
	// TargetAddr overrides 224.0.0.251:5353 for isolated loopback tests.
	TargetAddr string
	// AllowLoopback includes the loopback interface when browsing in isolated sandbox tests.
	AllowLoopback bool
}

// Browse sends an mDNS PTR query for _hydra-peer._tcp.local. across all active
// LAN multicast interfaces and collects responses until timeout or ctx cancellation,
// then closes all sockets cleanly.
func (b *MDNSBrowser) Browse(ctx context.Context, timeout time.Duration) ([]MDNSEntry, bool, error) {
	if timeout <= 0 {
		timeout = mdnsDefaultBrowseTimeout
	}
	customTarget := strings.TrimSpace(b.TargetAddr)
	targetStr := customTarget
	if targetStr == "" {
		targetStr = defaultMDNSMulticastAddr
	}
	dst, err := net.ResolveUDPAddr("udp4", targetStr)
	if err != nil {
		return nil, false, err
	}

	query := encodeMDNSQuery(MDNSServiceName)
	conns, err := openBrowseSockets(dst, query, customTarget == "", b.AllowLoopback)
	if err != nil {
		return nil, false, err
	}

	deadline := time.Now().Add(timeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	for _, conn := range conns {
		_ = conn.SetReadDeadline(deadline)
	}

	stopClose := context.AfterFunc(ctx, func() {
		now := time.Now()
		for _, conn := range conns {
			_ = conn.SetReadDeadline(now)
		}
	})
	defer stopClose()

	// Send one follow-up query for UDP reliability when browse window allows.
	browseDone := make(chan struct{})
	retransmitDone := make(chan struct{})
	go func() {
		defer close(retransmitDone)
		if timeout < 400*time.Millisecond {
			return
		}
		timer := time.NewTimer(250 * time.Millisecond)
		defer timer.Stop()
		select {
		case <-timer.C:
			for _, conn := range conns {
				_, _ = conn.WriteToUDP(query, dst)
			}
		case <-browseDone:
		case <-ctx.Done():
		}
	}()

	var (
		entriesMu    sync.Mutex
		entriesByKey = make(map[string]*MDNSEntry)
		readWG       sync.WaitGroup
	)
	readWG.Add(len(conns))
	for _, c := range conns {
		go func(conn *net.UDPConn) {
			defer readWG.Done()
			buf := make([]byte, 4096)
			for {
				n, src, rerr := conn.ReadFromUDP(buf)
				if rerr != nil {
					break
				}
				isResp, _, rrs, derr := decodeMDNSPacket(buf[:n])
				if derr != nil || !isResp {
					continue
				}
				entriesMu.Lock()
				parseMDNSResponseInto(entriesByKey, rrs, src)
				entriesMu.Unlock()
			}
		}(c)
	}
	readWG.Wait()

	close(browseDone)
	for _, conn := range conns {
		_ = conn.Close()
	}
	<-retransmitDone

	out := make([]MDNSEntry, 0, len(entriesByKey))
	for _, e := range entriesByKey {
		if len(e.Addresses) > 0 {
			out = append(out, *e)
		}
	}
	return out, true, nil
}

func openBrowseSockets(dst *net.UDPAddr, query []byte, multicastMode, allowLoopback bool) ([]*net.UDPConn, error) {
	if multicastMode && dst != nil && dst.IP != nil && dst.IP.IsMulticast() {
		lanIfaces := collectLANMulticastInterfaces()
		if allowLoopback {
			if lo, ok := findLoopbackMulticastInterface(); ok {
				lanIfaces = append(lanIfaces, lo)
			}
		}
		conns := make([]*net.UDPConn, 0, len(lanIfaces))
		var lastErr error
		for _, item := range lanIfaces {
			conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
			if err != nil {
				lastErr = err
				continue
			}
			if err := bindMulticastSendInterface(conn, item.Iface, item.IPv4); err != nil {
				_ = conn.Close()
				lastErr = err
				continue
			}
			if _, err := conn.WriteToUDP(query, dst); err != nil {
				_ = conn.Close()
				lastErr = err
				continue
			}
			conns = append(conns, conn)
		}
		if len(conns) > 0 {
			return conns, nil
		}
		// Fallback once to OS-default multicast route if no interface-bound socket succeeded.
		conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
		if err != nil {
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, err
		}
		if _, err := conn.WriteToUDP(query, dst); err != nil {
			_ = conn.Close()
			if lastErr != nil {
				return nil, lastErr
			}
			return nil, err
		}
		return []*net.UDPConn{conn}, nil
	}

	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		return nil, err
	}
	if _, err := conn.WriteToUDP(query, dst); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return []*net.UDPConn{conn}, nil
}

func parseMDNSResponseInto(dest map[string]*MDNSEntry, rrs []dnsRR, src *net.UDPAddr) {
	var (
		hasServicePTR bool
		port          = DefaultPeerPort
		txt           map[string]string
		ips           []string
	)
	for _, rr := range rrs {
		if rr.TTL == 0 {
			// Goodbye record; ignore.
			continue
		}
		switch rr.Type {
		case dnsTypePTR:
			if strings.EqualFold(rr.Name, MDNSServiceName) {
				hasServicePTR = true
			}
		case dnsTypeSRV:
			if len(rr.RData) >= 6 {
				p := int(binary.BigEndian.Uint16(rr.RData[4:6]))
				if p >= 1 && p <= 65535 {
					port = p
				}
			}
		case dnsTypeTXT:
			txt = parseTXTMap(rr.RData)
		case dnsTypeA:
			if len(rr.RData) == 4 {
				ip := net.IP(rr.RData).String()
				ips = append(ips, ip)
			}
		}
	}
	if !hasServicePTR && txt == nil {
		return
	}
	if len(ips) == 0 && src != nil && src.IP != nil {
		if v4 := src.IP.To4(); v4 != nil {
			ips = append(ips, v4.String())
		}
	}
	if portStr := txt["port"]; portStr != "" {
		if p, err := strconv.Atoi(portStr); err == nil && p >= 1 && p <= 65535 {
			port = p
		}
	}
	machineID := strings.TrimSpace(txt["machine_id"])
	key := machineID
	if key == "" && len(ips) > 0 {
		key = net.JoinHostPort(ips[0], strconv.Itoa(port))
	}
	if key == "" {
		return
	}

	entry, ok := dest[key]
	if !ok {
		if len(dest) >= maxMDNSEntries {
			return
		}
		entry = &MDNSEntry{
			MachineID: machineID,
			Name:      txt["name"],
			OS:        txt["os"],
			Arch:      txt["arch"],
			Version:   txt["version"],
			Port:      port,
		}
		dest[key] = entry
	}
	seen := make(map[string]struct{}, len(entry.Addresses))
	for _, a := range entry.Addresses {
		seen[a] = struct{}{}
	}
	for _, ip := range ips {
		if len(entry.Addresses) >= maxAddrsPerEntry {
			break
		}
		addr := net.JoinHostPort(ip, strconv.Itoa(port))
		if _, dup := seen[addr]; !dup {
			seen[addr] = struct{}{}
			entry.Addresses = append(entry.Addresses, addr)
		}
	}
}

// CollectLANIPv4Strings returns sorted non-loopback, non-link-local, non-CGNAT LAN IPv4 addresses.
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

func bindMulticastSendInterface(conn *net.UDPConn, ifi net.Interface, ip4 net.IP) error {
	v4 := ip4.To4()
	if v4 == nil {
		return fmt.Errorf("interface %s has no IPv4 address", ifi.Name)
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var addr4 [4]byte
	copy(addr4[:], v4)
	var sockErr error
	if ctrlErr := raw.Control(func(fd uintptr) {
		sockErr = setMulticastSendSockOpts(fd, ifi.Index, addr4)
	}); ctrlErr != nil {
		return ctrlErr
	}
	return sockErr
}

var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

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
			ifi.Flags&net.FlagPointToPoint != 0 {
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

func collectLANIPv4s() []net.IP {
	ifAddrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	var out []net.IP
	seen := make(map[string]struct{})
	for _, a := range ifAddrs {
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
	return out
}

func collectLANOrLoopbackIPv4s() []net.IP {
	// In explicit sandbox loopback testing, advertise 127.0.0.1 directly alongside any
	// usable LAN IPv4 so single-host loopback peer listeners remain reachable.
	out := []net.IP{net.IPv4(127, 0, 0, 1)}
	for _, ip := range collectLANIPv4s() {
		out = append(out, ip)
	}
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
