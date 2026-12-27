package relay

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/hub/auth"
	"github.com/66Ronghua99/Hydra/internal/hub/security"
	"github.com/coder/websocket"
	"github.com/google/uuid"
)

type clientConn struct {
	id       string
	deviceID string
	conn     *websocket.Conn
	send     chan []byte
	closed   chan struct{}
	once     sync.Once
}

func (cc *clientConn) close() {
	cc.once.Do(func() {
		close(cc.closed)
		_ = cc.conn.CloseNow()
	})
}

func (cc *clientConn) enqueue(msg []byte) bool {
	select {
	case <-cc.closed:
		return false
	default:
	}
	select {
	case cc.send <- msg:
		return true
	case <-cc.closed:
		return false
	default:
		// Slow or dead client: disconnect without blocking other clients.
		cc.close()
		return false
	}
}

func (rt *Router) handleClientWS(w http.ResponseWriter, r *http.Request) {
	deviceID := auth.DeviceIDFromContext(r.Context())
	if deviceID == "" {
		var ok bool
		deviceID, ok = rt.auth.ValidateRequest(r)
		if !ok {
			writeRelayError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
	}

	// Enforce strict Origin and Fetch Metadata checks aligned with --public-url.
	// Pass an explicit non-wildcard OriginPattern to websocket.Accept so tailscale serve
	// loopback reverse proxies work even if r.Host differs from the public Origin host.
	originPattern, originOK := security.ValidateClientWSOrigin(
		rt.publicBaseURL,
		rt.isTailscaleServe(),
		r.Host,
		r.Header,
	)
	if !originOK {
		writeRelayError(w, http.StatusForbidden, "origin not allowed")
		return
	}

	acceptOpts := &websocket.AcceptOptions{
		CompressionMode:      websocket.CompressionNoContextTakeover,
		CompressionThreshold: clientCompressionThreshold,
	}
	if originPattern != "" && !strings.EqualFold(originPattern, r.Host) {
		acceptOpts.OriginPatterns = []string{originPattern}
	}
	conn, err := websocket.Accept(w, r, acceptOpts)
	if err != nil {
		return
	}
	conn.SetReadLimit(clientReadLimit)

	cc := &clientConn{
		id:       uuid.NewString(),
		deviceID: deviceID,
		conn:     conn,
		send:     make(chan []byte, clientSendBuffer),
		closed:   make(chan struct{}),
	}

	rt.mu.Lock()
	rt.clients[cc.id] = cc
	rt.refreshClientsSnapLocked()
	rt.mu.Unlock()

	if active, err := rt.store.IsDeviceActive(deviceID); err != nil || !active {
		rt.mu.Lock()
		delete(rt.clients, cc.id)
		rt.refreshClientsSnapLocked()
		rt.mu.Unlock()
		cc.close()
		return
	}

	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		ticker := time.NewTicker(rt.effectiveWSPingInterval())
		defer ticker.Stop()

		// Reuse one cancellable context and one timer for the connection lifetime
		// to eliminate per-message context.WithTimeout allocations; any write or ping
		// timeout immediately closes the slow/dead client anyway.
		writeCtx, writeCancel := context.WithCancel(r.Context())
		defer writeCancel()
		writeTimer := time.AfterFunc(time.Hour, writeCancel)
		writeTimer.Stop()
		defer writeTimer.Stop()

		pingTimeout := rt.effectiveWSPingTimeout()
		for {
			select {
			case msg := <-cc.send:
				writeTimer.Reset(clientWriteTimeout)
				err := conn.Write(writeCtx, websocket.MessageText, msg)
				stopped := writeTimer.Stop()
				if err != nil || !stopped || writeCtx.Err() != nil {
					cc.close()
					return
				}
			case <-ticker.C:
				writeTimer.Reset(pingTimeout)
				err := conn.Ping(writeCtx)
				stopped := writeTimer.Stop()
				if err != nil || !stopped || writeCtx.Err() != nil {
					cc.close()
					return
				}
			case <-cc.closed:
				return
			case <-r.Context().Done():
				cc.close()
				return
			}
		}
	}()

	defer func() {
		rt.mu.Lock()
		delete(rt.clients, cc.id)
		rt.refreshClientsSnapLocked()
		rt.mu.Unlock()
		cc.close()
		<-writerDone
	}()

	for {
		if _, _, err := conn.Read(r.Context()); err != nil {
			return
		}
	}
}
