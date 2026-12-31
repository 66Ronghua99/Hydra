package mobilebridge

import (
	"context"
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/discovery"
)

const (
	maxInjectedMDNSPeers = 256
	maxInjectedAddrsPeer = 8
	maxInjectedFieldLen  = 128
)

// MDNSBridge is implemented by native mobile hosts (Android NsdManager / iOS
// NSNetServiceBrowser / NWBrowser) to supply LAN _hydra-peer._tcp discoveries
// without requiring raw multicast UDP sockets inside the Go runtime.
// All method signatures use gobind-compatible primitive types only.
type MDNSBridge interface {
	StartBrowse()
	StopBrowse()
}

type mdnsPeerCache struct {
	mu      sync.RWMutex
	entries map[string]discovery.MDNSEntry
}

func newMDNSPeerCache() *mdnsPeerCache {
	return &mdnsPeerCache{
		entries: make(map[string]discovery.MDNSEntry),
	}
}

func (c *mdnsPeerCache) upsert(machineID, name, addressesCSV string, port int) error {
	id := strings.TrimSpace(stripControlChars(machineID))
	if id == "" || len(id) > maxInjectedFieldLen {
		return fmt.Errorf("machine_id is required and must be <= %d bytes", maxInjectedFieldLen)
	}
	if port < 0 || port > 65535 {
		return fmt.Errorf("port must be between 0 and 65535")
	}
	defaultPort := port
	if defaultPort == 0 {
		defaultPort = discovery.DefaultPeerPort
	}

	rawParts := strings.Split(addressesCSV, ",")
	seen := make(map[string]struct{}, len(rawParts))
	addrs := make([]string, 0, len(rawParts))
	for _, raw := range rawParts {
		token := strings.TrimSpace(raw)
		if token == "" {
			continue
		}
		if port > 0 && !hasExplicitPort(token) {
			token = net.JoinHostPort(strings.Trim(token, "[]"), strconv.Itoa(port))
		}
		norm, err := discovery.NormalizePeerAddress(token, defaultPort)
		if err != nil {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		addrs = append(addrs, norm)
		if len(addrs) >= maxInjectedAddrsPeer {
			break
		}
	}
	if len(addrs) == 0 {
		return fmt.Errorf("at least one valid peer address is required")
	}

	cleanName := strings.TrimSpace(stripControlChars(name))
	if len(cleanName) > maxInjectedFieldLen {
		cleanName = cleanName[:maxInjectedFieldLen]
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if _, exists := c.entries[id]; !exists && len(c.entries) >= maxInjectedMDNSPeers {
		return fmt.Errorf("injected mDNS peer cache full (max %d)", maxInjectedMDNSPeers)
	}
	c.entries[id] = discovery.MDNSEntry{
		MachineID: id,
		Name:      cleanName,
		Port:      defaultPort,
		Addresses: addrs,
	}
	return nil
}

func (c *mdnsPeerCache) remove(machineID string) {
	id := strings.TrimSpace(machineID)
	if id == "" {
		return
	}
	c.mu.Lock()
	delete(c.entries, id)
	c.mu.Unlock()
}

func (c *mdnsPeerCache) browse(_ context.Context, _ time.Duration) ([]discovery.MDNSEntry, bool, error) {
	c.mu.RLock()
	out := make([]discovery.MDNSEntry, 0, len(c.entries))
	for _, entry := range c.entries {
		cp := entry
		cp.Addresses = append([]string(nil), entry.Addresses...)
		out = append(out, cp)
	}
	c.mu.RUnlock()

	sort.Slice(out, func(i, j int) bool {
		return out[i].MachineID < out[j].MachineID
	})
	return out, true, nil
}

func hasExplicitPort(raw string) bool {
	if _, _, err := net.SplitHostPort(raw); err == nil {
		return true
	}
	return false
}

func stripControlChars(raw string) string {
	if raw == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(raw))
	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if ch < 0x20 || ch == 0x7f {
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}
