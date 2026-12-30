package client

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/coder/websocket"
)

type peerSession struct {
	controllerID string
	ac           *activeConn
	cancel       context.CancelFunc
}

// ServePeerConn attaches an already-authenticated inbound P2P controller
// WebSocket connection to the shared RPC, binary-media, and event transport.
//
// When stillTrusted is non-nil, it is invoked strictly AFTER registering the
// session in peerConns. Combined with revoke callers updating the store BEFORE
// calling DisconnectController, this closes the revoke-during-handshake TOCTOU
// window completely.
func (tc *TunnelClient) ServePeerConn(
	ctx context.Context,
	controllerID string,
	conn *websocket.Conn,
	stillTrusted func() bool,
) error {
	if conn == nil {
		return fmt.Errorf("peer websocket conn must not be nil")
	}
	conn.SetReadLimit(agentReadLimit)
	connCtx, connCancel := context.WithCancel(ctx)
	ac := newActiveConn(conn, connCtx, tc.effectiveWriteTimeout())
	ps := &peerSession{
		controllerID: strings.TrimSpace(controllerID),
		ac:           ac,
		cancel:       connCancel,
	}

	tc.mu.Lock()
	if tc.peerConns == nil {
		tc.peerConns = make(map[*peerSession]struct{})
	}
	tc.peerConns[ps] = struct{}{}
	tc.mu.Unlock()

	defer func() {
		tc.mu.Lock()
		delete(tc.peerConns, ps)
		tc.mu.Unlock()
	}()

	if stillTrusted != nil && !stillTrusted() {
		tc.mu.Lock()
		delete(tc.peerConns, ps)
		tc.mu.Unlock()
		ac.setCloseReason("controller revoked during handshake")
		connCancel()
		_ = conn.CloseNow()
		<-ac.writerDone
		return errors.New("controller revoked during handshake")
	}

	return tc.serveConn(connCtx, connCancel, ac, conn)
}

// DisconnectController immediately terminates all active P2P WebSocket sessions
// belonging to controllerID (e.g., upon trust revocation or public key rotation).
func (tc *TunnelClient) DisconnectController(controllerID string) int {
	id := strings.TrimSpace(controllerID)
	if id == "" {
		return 0
	}
	tc.mu.Lock()
	var victims []*peerSession
	for ps := range tc.peerConns {
		if ps.controllerID == id {
			victims = append(victims, ps)
			delete(tc.peerConns, ps)
		}
	}
	tc.mu.Unlock()

	for _, ps := range victims {
		ps.ac.setCloseReason("controller revoked")
		ps.cancel()
		_ = ps.ac.conn.CloseNow()
	}
	return len(victims)
}

// DisconnectAllPeers immediately terminates all active inbound P2P WebSocket
// sessions (used during deterministic Peer Server shutdown).
func (tc *TunnelClient) DisconnectAllPeers() int {
	tc.mu.Lock()
	victims := make([]*peerSession, 0, len(tc.peerConns))
	for ps := range tc.peerConns {
		victims = append(victims, ps)
		delete(tc.peerConns, ps)
	}
	tc.mu.Unlock()

	for _, ps := range victims {
		ps.ac.setCloseReason("peer server shutting down")
		ps.cancel()
		_ = ps.ac.conn.CloseNow()
	}
	return len(victims)
}

// ConnectedPeerCount returns the number of currently active inbound P2P peer connections.
func (tc *TunnelClient) ConnectedPeerCount() int {
	tc.mu.Lock()
	defer tc.mu.Unlock()
	return len(tc.peerConns)
}
