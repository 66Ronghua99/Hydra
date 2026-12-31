package protocol

import "fmt"

// ActionDiscoverPeers is a read-only RPC allowing authenticated peer controllers
// (such as mobile clients that cannot invoke local Tailscale CLIs directly) to
// discover other reachable Hydra peers visible from this host.
const ActionDiscoverPeers = "discover_peers"

// PeerInfoResponse is returned by GET /peer/info when discoverable is enabled.
// It intentionally exposes only basic node identity and pairing readiness—never
// session lists, project paths, workspaces, or secrets.
type PeerInfoResponse struct {
	MachineID     string `json:"machine_id"`
	Name          string `json:"name"`
	OS            string `json:"os"`
	Arch          string `json:"arch,omitempty"`
	Version       string `json:"version,omitempty"`
	Channel       string `json:"channel,omitempty"`
	Commit        string `json:"commit,omitempty"`
	Mode          string `json:"mode,omitempty" tstype:"'control' | 'readonly'"`
	Discoverable  bool   `json:"discoverable"`
	Pairable      bool   `json:"pairable"`
	MachinePubKey string `json:"machine_pubkey"`
}

// PeerPairRequest is sent to POST /peer/pair to exchange a 6-digit pairing code
// for persistent Ed25519 controller trust.
type PeerPairRequest struct {
	Code             string `json:"code"`
	ControllerID     string `json:"controller_id"`
	ControllerName   string `json:"controller_name"`
	ControllerPubKey string `json:"controller_pubkey"`
}

// PeerPairResponse is returned on successful pairing (or local auto-authorization).
type PeerPairResponse struct {
	MachineID     string `json:"machine_id"`
	Name          string `json:"name"`
	MachinePubKey string `json:"machine_pubkey"`
	OS            string `json:"os"`
	Arch          string `json:"arch,omitempty"`
	Version       string `json:"version,omitempty"`
	Mode          string `json:"mode,omitempty" tstype:"'control' | 'readonly'"`
}

// PeerAuthChallenge is sent by agent-server as the first frame on /ws/peer.
type PeerAuthChallenge struct {
	MachineID string `json:"machine_id"`
	Nonce     string `json:"nonce"`
	Timestamp int64  `json:"timestamp"`
}

// PeerAuthResponse is sent by a trusted controller on /ws/peer signing the challenge.
type PeerAuthResponse struct {
	ControllerID string `json:"controller_id"`
	Nonce        string `json:"nonce"`
	Timestamp    int64  `json:"timestamp"`
	Signature    string `json:"signature"`
}

// PeerAuthOK confirms mutual authentication on /ws/peer and advertises capabilities.
type PeerAuthOK struct {
	MachineID    string             `json:"machine_id"`
	Name         string             `json:"name,omitempty"`
	OS           string             `json:"os,omitempty"`
	Arch         string             `json:"arch,omitempty"`
	Version      string             `json:"version,omitempty"`
	Channel      string             `json:"channel,omitempty"`
	Commit       string             `json:"commit,omitempty"`
	Mode         string             `json:"mode,omitempty" tstype:"'control' | 'readonly'"`
	Capabilities *AgentCapabilities `json:"capabilities,omitempty"`
}

// PairingCodeState describes the current ephemeral 6-digit pairing code window.
type PairingCodeState struct {
	Code             string `json:"code,omitempty"`
	ExpiresAt        int64  `json:"expires_at,omitempty"`
	RemainingSeconds int    `json:"remaining_seconds"`
	Active           bool   `json:"active"`
}

// TrustedControllerRecord represents a paired controller authorized to connect
// over /ws/peer and submit Ed25519-signed control writes.
type TrustedControllerRecord struct {
	ControllerID string `json:"controller_id"`
	Name         string `json:"name"`
	PubKey       string `json:"pubkey"`
	PairedAt     int64  `json:"paired_at"`
	LastSeenAt   int64  `json:"last_seen_at"`
	IsLocal      bool   `json:"is_local,omitempty"`
}

// PeerAuthorizeLocalRequest registers a local controller on the local-only UDS admin socket.
type PeerAuthorizeLocalRequest struct {
	ControllerID     string `json:"controller_id"`
	ControllerName   string `json:"controller_name"`
	ControllerPubKey string `json:"controller_pubkey"`
}

// PeerPairingEvent is emitted over GET /admin/pairing-wait when a controller pairs.
type PeerPairingEvent struct {
	ControllerID   string `json:"controller_id"`
	ControllerName string `json:"controller_name"`
	PairedAt       int64  `json:"paired_at"`
}

// PeerStatusResponse is returned by GET /admin/status on the local UDS admin socket.
type PeerStatusResponse struct {
	MachineID       string   `json:"machine_id"`
	MachineName     string   `json:"machine_name"`
	MachinePubKey   string   `json:"machine_pubkey"`
	PeerListen      string   `json:"peer_listen"`
	Discoverable    bool     `json:"discoverable"`
	Pairable        bool     `json:"pairable"`
	TailscaleIPs    []string `json:"tailscale_ips,omitempty"`
	TailscaleDNS    string   `json:"tailscale_dns,omitempty"`
	LANAddresses    []string `json:"lan_addresses,omitempty"`
	ControllerCount int      `json:"controller_count"`
}

// PeerAuthChallengeMessage returns the canonical domain-separated bytes signed
// by a controller during the /ws/peer mutual Ed25519 handshake.
func PeerAuthChallengeMessage(machineID, controllerID, nonce string, ts int64) []byte {
	return []byte(fmt.Sprintf("hydra-peer-ws-auth-v1|%s|%s|%s|%d", machineID, controllerID, nonce, ts))
}

// DiscoverPeersRPCRequest triggers read-only peer-assisted Tailscale/LAN
// discovery from a trusted host (used by mobile clients that cannot invoke
// local Tailscale CLI binaries directly).
type DiscoverPeersRPCRequest struct {
	Refresh bool `json:"refresh,omitempty"`
}

// DiscoveredPeerRPCEntry describes a single non-secret Hydra peer observed on
// the host's Tailscale or LAN network. It never exposes pairing codes or secrets.
type DiscoveredPeerRPCEntry struct {
	MachineID     string   `json:"machine_id"`
	Name          string   `json:"name"`
	OS            string   `json:"os"`
	Arch          string   `json:"arch,omitempty"`
	Version       string   `json:"version,omitempty"`
	MachinePubKey string   `json:"machine_pubkey,omitempty"`
	Addresses     []string `json:"addresses"`
	Sources       []string `json:"sources"`
	Pairable      bool     `json:"pairable"`
}

// DiscoverPeersRPCResponse is returned by the strictly read-only discover_peers RPC.
type DiscoverPeersRPCResponse struct {
	Peers              []DiscoveredPeerRPCEntry `json:"peers"`
	TailscaleAvailable bool                     `json:"tailscale_available"`
	LANAvailable       bool                     `json:"lan_available"`
	ScannedAt          int64                    `json:"scanned_at"`
}
