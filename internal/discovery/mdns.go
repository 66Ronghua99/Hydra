package discovery

import (
	"context"
	"encoding/binary"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultMDNSMulticastAddr = "224.0.0.251:5353"
	mdnsDefaultTTLSec        = 120
	mdnsDefaultBrowseTimeout = 1500 * time.Millisecond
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
}

// MDNSAdvertiser responds to LAN mDNS queries for _hydra-peer._tcp.local. and
// supports dynamic SetEnabled toggling with zero goroutine leaks on Close.
type MDNSAdvertiser struct {
	info       MDNSAdvertiserInfo
	listenAddr string
	localIPsFn func() []net.IP

	mu           sync.Mutex
	enabled      bool
	running      bool
	closed       bool
	conn         net.PacketConn
	target       *net.UDPAddr
	stopCtxWatch func() bool
	wg           sync.WaitGroup
}

// NewMDNSAdvertiser constructs a LAN mDNS advertiser for _hydra-peer._tcp.
func NewMDNSAdvertiser(info MDNSAdvertiserInfo, opts ...MDNSAdvertiserOptions) *MDNSAdvertiser {
	var o MDNSAdvertiserOptions
	if len(opts) > 0 {
		o = opts[0]
	}
	ipFn := o.LocalIPsFn
	if ipFn == nil {
		ipFn = collectLANIPv4s
	}
	if info.Port <= 0 {
		info.Port = DefaultPeerPort
	}
	return &MDNSAdvertiser{
		info:       info,
		listenAddr: strings.TrimSpace(o.ListenAddr),
		localIPsFn: ipFn,
	}
}

// Start begins advertising on the LAN if not already running.
func (a *MDNSAdvertiser) Start(ctx context.Context) error {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil
	}
	a.enabled = true
	if a.running {
		a.mu.Unlock()
		return nil
	}
	conn, target, err := a.openSocket()
	if err != nil {
		a.mu.Unlock()
		return err
	}
	a.conn = conn
	a.target = target
	a.running = true
	a.wg.Add(1)
	if ctx != nil && a.stopCtxWatch == nil {
		a.stopCtxWatch = context.AfterFunc(ctx, a.Close)
	}
	a.mu.Unlock()

	// Send initial announcement when targeting multicast.
	if target != nil && target.IP.IsMulticast() {
		a.sendAnnouncement(conn, target, mdnsDefaultTTLSec)
	}

	go func() {
		defer a.wg.Done()
		a.serveLoop(conn)
	}()
	return nil
}

// Addr returns the bound UDP address (useful for ephemeral port unit tests).
func (a *MDNSAdvertiser) Addr() string {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.conn == nil {
		return ""
	}
	return a.conn.LocalAddr().String()
}

// SetEnabled dynamically toggles advertising when agent-server's discoverable flag changes.
func (a *MDNSAdvertiser) SetEnabled(enabled bool) error {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return nil
	}
	a.enabled = enabled
	running := a.running
	conn := a.conn
	target := a.target
	a.mu.Unlock()

	if enabled && !running {
		return a.Start(context.Background())
	}
	if !enabled && running {
		if conn != nil && target != nil && target.IP.IsMulticast() {
			a.sendAnnouncement(conn, target, 0) // RFC 6762 goodbye packet (TTL=0)
		}
		a.stopSocket()
	}
	return nil
}

// Close sends a goodbye packet (TTL=0), closes the UDP socket, and waits for
// the serve goroutine to exit cleanly.
func (a *MDNSAdvertiser) Close() {
	if a == nil {
		return
	}
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		a.wg.Wait()
		return
	}
	a.closed = true
	a.enabled = false
	conn := a.conn
	target := a.target
	stopWatch := a.stopCtxWatch
	a.stopCtxWatch = nil
	a.mu.Unlock()

	if stopWatch != nil {
		stopWatch()
	}

	if conn != nil && target != nil && target.IP.IsMulticast() {
		a.sendAnnouncement(conn, target, 0)
	}
	a.stopSocket()
}

func (a *MDNSAdvertiser) stopSocket() {
	a.mu.Lock()
	conn := a.conn
	a.conn = nil
	a.target = nil
	a.running = false
	a.mu.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
	a.wg.Wait()
}

func (a *MDNSAdvertiser) openSocket() (net.PacketConn, *net.UDPAddr, error) {
	if a.listenAddr != "" {
		pc, err := net.ListenPacket("udp4", a.listenAddr)
		if err != nil {
			return nil, nil, err
		}
		udpAddr, _ := pc.LocalAddr().(*net.UDPAddr)
		return pc, udpAddr, nil
	}
	mcastAddr, err := net.ResolveUDPAddr("udp4", defaultMDNSMulticastAddr)
	if err != nil {
		return nil, nil, err
	}
	conn, err := net.ListenMulticastUDP("udp4", nil, mcastAddr)
	if err != nil {
		return nil, nil, err
	}
	return conn, mcastAddr, nil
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
}

// Browse sends an mDNS PTR query for _hydra-peer._tcp.local. and collects
// responses until timeout or ctx cancellation, then closes its socket cleanly.
func (b *MDNSBrowser) Browse(ctx context.Context, timeout time.Duration) ([]MDNSEntry, bool, error) {
	if timeout <= 0 {
		timeout = mdnsDefaultBrowseTimeout
	}
	targetStr := strings.TrimSpace(b.TargetAddr)
	if targetStr == "" {
		targetStr = defaultMDNSMulticastAddr
	}
	dst, err := net.ResolveUDPAddr("udp4", targetStr)
	if err != nil {
		return nil, false, err
	}

	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		return nil, false, err
	}
	defer conn.Close()

	query := encodeMDNSQuery(MDNSServiceName)
	if _, err := conn.WriteToUDP(query, dst); err != nil {
		return nil, false, err
	}

	deadline := time.Now().Add(timeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	_ = conn.SetReadDeadline(deadline)

	stopClose := context.AfterFunc(ctx, func() {
		_ = conn.SetReadDeadline(time.Now())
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
			_, _ = conn.WriteToUDP(query, dst)
		case <-browseDone:
		case <-ctx.Done():
		}
	}()
	defer func() {
		close(browseDone)
		_ = conn.Close()
		<-retransmitDone
	}()

	entriesByKey := make(map[string]*MDNSEntry)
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
		parseMDNSResponseInto(entriesByKey, rrs, src)
	}

	out := make([]MDNSEntry, 0, len(entriesByKey))
	for _, e := range entriesByKey {
		if len(e.Addresses) > 0 {
			out = append(out, *e)
		}
	}
	return out, true, nil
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

func collectLANIPv4s() []net.IP {
	cgnat := netip.MustParsePrefix("100.64.0.0/10")
	ifAddrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}
	var out []net.IP
	seen := make(map[string]struct{})
	for _, a := range ifAddrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok || ipNet.IP == nil {
			continue
		}
		parsed, ok := netip.AddrFromSlice(ipNet.IP)
		if !ok {
			continue
		}
		parsed = parsed.Unmap()
		if !parsed.Is4() || parsed.IsLoopback() || parsed.IsLinkLocalUnicast() || parsed.IsMulticast() || parsed.IsUnspecified() || cgnat.Contains(parsed) {
			continue
		}
		s := parsed.String()
		if _, dup := seen[s]; dup {
			continue
		}
		seen[s] = struct{}{}
		out = append(out, net.ParseIP(s).To4())
	}
	return out
}
