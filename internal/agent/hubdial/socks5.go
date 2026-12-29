package hubdial

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	socks5Version         = 0x05
	socks5AuthNone        = 0x00
	socks5AuthUserPass    = 0x02
	socks5AuthNoAccept    = 0xff
	socks5UserPassVersion = 0x01
	socks5CmdConnect      = 0x01
	socks5AtypIPv4        = 0x01
	socks5AtypDomain      = 0x03
	socks5AtypIPv6        = 0x04
)

// dialSOCKS5 connects to a SOCKS5/SOCKS5h proxy and tunnels TCP to targetHost:targetPort
// using pure Go standard library (RFC 1928 + RFC 1929).
func dialSOCKS5(
	ctx context.Context,
	proxyURL *url.URL,
	proxyAddr string,
	targetHost string,
	targetPort int,
	dialTimeout time.Duration,
) (net.Conn, error) {
	dialer := &net.Dialer{
		Timeout:   dialTimeout,
		KeepAlive: 30 * time.Second,
	}
	conn, err := dialer.DialContext(ctx, "tcp", proxyAddr)
	if err != nil {
		return nil, fmt.Errorf("dial socks5 proxy %s: %w", proxyAddr, err)
	}

	handshakeDone := false
	defer func() {
		if !handshakeDone {
			_ = conn.Close()
		}
	}()

	deadline := time.Now().Add(dialTimeout)
	if ctxDeadline, ok := ctx.Deadline(); ok && ctxDeadline.Before(deadline) {
		deadline = ctxDeadline
	}
	if err := conn.SetDeadline(deadline); err != nil {
		return nil, fmt.Errorf("set socks5 deadline: %w", err)
	}

	// 1. Method negotiation.
	var username, password string
	hasAuth := false
	if proxyURL.User != nil {
		username = proxyURL.User.Username()
		password, _ = proxyURL.User.Password()
		if len(username) > 255 || len(password) > 255 {
			return nil, fmt.Errorf("socks5 credentials exceed 255 byte RFC 1929 limit")
		}
		hasAuth = true
	}

	methods := []byte{socks5AuthNone}
	if hasAuth {
		methods = []byte{socks5AuthNone, socks5AuthUserPass}
	}
	greeting := make([]byte, 0, 2+len(methods))
	greeting = append(greeting, socks5Version, byte(len(methods)))
	greeting = append(greeting, methods...)
	if _, err := conn.Write(greeting); err != nil {
		return nil, fmt.Errorf("socks5 greeting write: %w", err)
	}

	var methodResp [2]byte
	if _, err := io.ReadFull(conn, methodResp[:]); err != nil {
		return nil, fmt.Errorf("socks5 greeting read: %w", err)
	}
	if methodResp[0] != socks5Version {
		return nil, fmt.Errorf("unexpected socks5 version %d", methodResp[0])
	}

	switch methodResp[1] {
	case socks5AuthNone:
		// OK
	case socks5AuthUserPass:
		if !hasAuth {
			return nil, fmt.Errorf("socks5 proxy requires username/password authentication")
		}
		authReq := make([]byte, 0, 3+len(username)+len(password))
		authReq = append(authReq, socks5UserPassVersion, byte(len(username)))
		authReq = append(authReq, username...)
		authReq = append(authReq, byte(len(password)))
		authReq = append(authReq, password...)
		if _, err := conn.Write(authReq); err != nil {
			return nil, fmt.Errorf("socks5 auth write: %w", err)
		}
		var authResp [2]byte
		if _, err := io.ReadFull(conn, authResp[:]); err != nil {
			return nil, fmt.Errorf("socks5 auth read: %w", err)
		}
		if authResp[1] != 0x00 {
			return nil, fmt.Errorf("socks5 proxy authentication failed (status=%d)", authResp[1])
		}
	case socks5AuthNoAccept:
		return nil, fmt.Errorf("socks5 proxy rejected all authentication methods")
	default:
		return nil, fmt.Errorf("socks5 proxy selected unsupported auth method %d", methodResp[1])
	}

	// 2. CONNECT request.
	// Use ATYP=0x03 (domain) for socks5h:// or non-IP hosts so the proxy resolves MagicDNS remotely.
	req := make([]byte, 0, 7+len(targetHost))
	req = append(req, socks5Version, socks5CmdConnect, 0x00)

	sendDomain := strings.EqualFold(proxyURL.Scheme, "socks5h")
	if addr, parseErr := netip.ParseAddr(targetHost); parseErr == nil {
		addr = addr.Unmap()
		if addr.Is4() {
			req = append(req, socks5AtypIPv4)
			b := addr.As4()
			req = append(req, b[:]...)
		} else {
			req = append(req, socks5AtypIPv6)
			b := addr.As16()
			req = append(req, b[:]...)
		}
	} else {
		if !sendDomain {
			// Resolve locally for plain socks5:// if possible; fall back to domain if unresolved.
			if ips, lookupErr := net.DefaultResolver.LookupIPAddr(ctx, targetHost); lookupErr == nil && len(ips) > 0 {
				if addr, ok := netip.AddrFromSlice(ips[0].IP); ok {
					addr = addr.Unmap()
					if addr.Is4() {
						req = append(req, socks5AtypIPv4)
						b := addr.As4()
						req = append(req, b[:]...)
						goto appendPort
					} else if addr.Is6() {
						req = append(req, socks5AtypIPv6)
						b := addr.As16()
						req = append(req, b[:]...)
						goto appendPort
					}
				}
			}
		}
		if len(targetHost) == 0 || len(targetHost) > 255 {
			return nil, fmt.Errorf("invalid socks5 target host length (%d)", len(targetHost))
		}
		req = append(req, socks5AtypDomain, byte(len(targetHost)))
		req = append(req, targetHost...)
	}

appendPort:
	var portBuf [2]byte
	binary.BigEndian.PutUint16(portBuf[:], uint16(targetPort))
	req = append(req, portBuf[:]...)

	if _, err := conn.Write(req); err != nil {
		return nil, fmt.Errorf("socks5 connect write: %w", err)
	}

	var hdr [4]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		return nil, fmt.Errorf("socks5 connect reply read: %w", err)
	}
	if hdr[0] != socks5Version {
		return nil, fmt.Errorf("unexpected socks5 reply version %d", hdr[0])
	}
	if hdr[1] != 0x00 {
		return nil, fmt.Errorf("socks5 connect rejected by proxy (reply=%d)", hdr[1])
	}

	// Drain bound address + bound port.
	var discardLen int
	switch hdr[3] {
	case socks5AtypIPv4:
		discardLen = 4 + 2
	case socks5AtypIPv6:
		discardLen = 16 + 2
	case socks5AtypDomain:
		var lenBuf [1]byte
		if _, err := io.ReadFull(conn, lenBuf[:]); err != nil {
			return nil, fmt.Errorf("socks5 reply domain len read: %w", err)
		}
		discardLen = int(lenBuf[0]) + 2
	default:
		return nil, fmt.Errorf("unexpected socks5 reply address type %d", hdr[3])
	}
	if _, err := io.CopyN(io.Discard, conn, int64(discardLen)); err != nil {
		return nil, fmt.Errorf("socks5 reply tail read: %w", err)
	}

	// Clear handshake deadline before returning the live tunnel connection.
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return nil, fmt.Errorf("clear socks5 deadline: %w", err)
	}
	handshakeDone = true
	return conn, nil
}

func parsePortStrict(portStr string) (int, error) {
	p, err := strconv.Atoi(portStr)
	if err != nil || p < 1 || p > 65535 {
		return 0, fmt.Errorf("invalid port %q", portStr)
	}
	return p, nil
}
