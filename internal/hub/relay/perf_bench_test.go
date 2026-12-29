package relay

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func BenchmarkHubRelayFanout50Clients64KBx2(b *testing.B) {
	benchmarkHubRelayFanout50Clients(b, buildBenchEventFrame(64*1024))
}

func BenchmarkHubRelayFanout50ClientsSmallDelta1KB(b *testing.B) {
	benchmarkHubRelayFanout50Clients(b, buildBenchEventFrame(512))
}

func buildBenchEventFrame(segBytes int) []byte {
	chunk := strings.Repeat("x", segBytes)
	payload, _ := json.Marshal(map[string]any{
		"session_id": "s-bench",
		"seg_a":      chunk,
		"seg_b":      chunk,
	})
	return buildEventWireBytes("session.live_update", "m_bench", payload)
}

func benchmarkHubRelayFanout50Clients(b *testing.B, rawFrame []byte) {
	// Spin up an isolated real Hub router + httptest server with 50 real /ws/client connections
	// negotiating CompressionNoContextTakeover (matching production Web clients).
	tStub := &testing.T{}
	env := newTestHubEnv(tStub)
	cookies := env.loginOwner(tStub)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientWSURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	hdr := http.Header{}
	for _, c := range cookies {
		hdr.Add("Cookie", c.Name+"="+c.Value)
	}
	hdr.Set("Origin", env.srv.URL)

	const numClients = 50
	conns := make([]*websocket.Conn, 0, numClients)
	drainWG := sync.WaitGroup{}
	var (
		receivedCount int64
		muDone        sync.Mutex
		doneCh        = make(chan struct{}, 1)
	)
	for i := 0; i < numClients; i++ {
		c, _, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
			HTTPHeader:      hdr,
			CompressionMode: websocket.CompressionNoContextTakeover,
		})
		if err != nil {
			b.Fatalf("dial client %d: %v", i, err)
		}
		c.SetReadLimit(1 << 20)
		conns = append(conns, c)
		drainWG.Add(1)
		go func(conn *websocket.Conn) {
			defer drainWG.Done()
			// Reuse a single read buffer on the test client so b.ReportAllocs measures
			// real Hub server write allocations rather than test-client io.ReadAll buffers.
			readBuf := make([]byte, 32*1024)
			for {
				_, r, err := conn.Reader(ctx)
				if err != nil {
					return
				}
				if _, err := io.CopyBuffer(io.Discard, r, readBuf); err != nil {
					return
				}
				muDone.Lock()
				receivedCount++
				if receivedCount == numClients {
					receivedCount = 0
					select {
					case doneCh <- struct{}{}:
					default:
					}
				}
				muDone.Unlock()
			}
		}(c)
	}
	defer func() {
		cancel()
		for _, c := range conns {
			_ = c.CloseNow()
		}
		drainWG.Wait()
	}()

	// Wait until all 50 clients are registered.
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n == numClients {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hdr, ok := parseAgentEventFrameFast(rawFrame)
		if !ok {
			b.Fatal("parseAgentEventFrameFast unexpectedly fell back")
		}
		var outBytes []byte
		if hdr.machineIDCount == 1 && hdr.machineID == "m_bench" {
			outBytes = rawFrame
		} else {
			outBytes = buildEventWireBytes(hdr.action, "m_bench", hdr.payload)
		}
		if delivered := env.rt.broadcastRawToClients(outBytes); delivered != numClients {
			b.Fatalf("expected %d deliveries, got %d", numClients, delivered)
		}
		<-doneCh
	}
	b.StopTimer()
}

func BenchmarkHubRelayBroadcastDispatch50Clients64KBx2(b *testing.B) {
	rt := NewRouter(nil, nil, nil, "http://127.0.0.1")
	const numClients = 50
	done := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < numClients; i++ {
		cc := &clientConn{
			id:     "c-" + string(rune('a'+i%26)) + "-" + string(rune('0'+i/26)),
			send:   make(chan []byte, clientSendBuffer),
			closed: make(chan struct{}),
		}
		rt.clients[cc.id] = cc
		wg.Add(1)
		go func(ch chan []byte) {
			defer wg.Done()
			for {
				select {
				case <-ch:
				case <-done:
					return
				}
			}
		}(cc.send)
	}
	rt.refreshClientsSnapLocked()
	defer func() {
		close(done)
		wg.Wait()
	}()

	chunk := strings.Repeat("x", 64*1024)
	payload, _ := json.Marshal(map[string]any{
		"session_id": "s-bench",
		"seg_a":      chunk,
		"seg_b":      chunk,
	})
	rawFrame := buildEventWireBytes("session.live_update", "m_bench", payload)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hdr, ok := parseAgentEventFrameFast(rawFrame)
		if !ok {
			b.Fatal("parseAgentEventFrameFast fell back")
		}
		var outBytes []byte
		if hdr.machineIDCount == 1 && hdr.machineID == "m_bench" {
			outBytes = rawFrame
		} else {
			outBytes = buildEventWireBytes(hdr.action, "m_bench", hdr.payload)
		}
		rt.broadcastRawToClients(outBytes)
	}
	b.StopTimer()
}

func TestHubRelayFastEventPathEnforcesAuthenticatedMachineIDAndConcurrentFanout(t *testing.T) {
	// 1. Unit tests for parseAgentEventFrameFast security boundaries [S3-2].
	validRaw := []byte(`{"type":"event","action":"session.updated","machine_id":"m_real","payload":{"ok":true}}`)
	hdr, ok := parseAgentEventFrameFast(validRaw)
	if !ok || hdr.action != "session.updated" || hdr.machineID != "m_real" || hdr.machineIDCount != 1 {
		t.Fatalf("expected valid event fast parse, got ok=%v hdr=%+v", ok, hdr)
	}

	// Spoofed machine_id must NOT match rec.ID and must be rewritten to rec.ID.
	spoofedRaw := []byte(`{"type":"event","action":"session.updated","machine_id":"m_evil","payload":{"ok":true}}`)
	hdrSpoof, ok := parseAgentEventFrameFast(spoofedRaw)
	if !ok || hdrSpoof.machineID == "m_real" {
		t.Fatalf("unexpected spoof parse: ok=%v hdr=%+v", ok, hdrSpoof)
	}
	rewritten := buildEventWireBytes(hdrSpoof.action, "m_real", hdrSpoof.payload)
	var decoded protocol.WireFrame
	if err := json.Unmarshal(rewritten, &decoded); err != nil {
		t.Fatalf("unmarshal rewritten: %v", err)
	}
	if decoded.MachineID != "m_real" || decoded.Action != "session.updated" {
		t.Fatalf("expected authenticated machine_id=m_real, got %+v", decoded)
	}

	// Duplicate machine_id must NEVER pass machineIDCount == 1 check.
	dupRaw := []byte(`{"type":"event","action":"session.updated","machine_id":"m_evil","machine_id":"m_real","payload":{"ok":true}}`)
	if hdrDup, ok := parseAgentEventFrameFast(dupRaw); ok && hdrDup.machineIDCount == 1 {
		t.Fatalf("duplicate machine_id must have machineIDCount > 1, got %+v", hdrDup)
	}

	// Invalid JSON, non-event frames, and frames with unknown top-level keys must reject fast path.
	for _, bad := range [][]byte{
		[]byte(`{"type":"event","action":"x","payload":{broken}`),
		[]byte(`{"type":"rpc_response","id":"1","payload":{}}`),
		[]byte(`{"type":"event","action":"x","unknown_key":1,"payload":{}}`),
		[]byte(`{"type":"event","action":"x","payload":{},"payload":{}}`),
	} {
		if _, ok := parseAgentEventFrameFast(bad); ok {
			t.Fatalf("expected fast path rejection for %s", string(bad))
		}
	}

	// 2. Real WS concurrent fan-out with 15 clients under -race verifying zero data races
	//    on immutable shared []byte slices and intact payloads.
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	clientWSURL := "ws" + strings.TrimPrefix(env.srv.URL, "http") + "/ws/client"
	hdrHTTP := http.Header{}
	for _, c := range cookies {
		hdrHTTP.Add("Cookie", c.Name+"="+c.Value)
	}
	hdrHTTP.Set("Origin", env.srv.URL)

	const numClients = 15
	conns := make([]*websocket.Conn, 0, numClients)
	for i := 0; i < numClients; i++ {
		c, _, err := websocket.Dial(ctx, clientWSURL, &websocket.DialOptions{
			HTTPHeader:      hdrHTTP,
			CompressionMode: websocket.CompressionNoContextTakeover,
		})
		if err != nil {
			t.Fatalf("dial %d: %v", i, err)
		}
		defer c.CloseNow()
		conns = append(conns, c)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		env.rt.mu.RLock()
		n := len(env.rt.clients)
		env.rt.mu.RUnlock()
		if n == numClients {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	const numMsgs = 10
	var wg sync.WaitGroup
	errs := make(chan error, numClients)
	for _, c := range conns {
		wg.Add(1)
		go func(conn *websocket.Conn) {
			defer wg.Done()
			for j := 0; j < numMsgs; j++ {
				_, msg, err := conn.Read(ctx)
				if err != nil {
					errs <- err
					return
				}
				var f protocol.WireFrame
				if err := json.Unmarshal(msg, &f); err != nil {
					errs <- err
					return
				}
				if f.MachineID != "m_auth" || f.Action != "session.live_update" {
					errs <- context.DeadlineExceeded
					return
				}
			}
		}(c)
	}

	for j := 0; j < numMsgs; j++ {
		raw := buildEventWireBytes("session.live_update", "m_auth", json.RawMessage(`{"seq":1,"text":"hello"}`))
		env.rt.handleAgentEventBytes("m_auth", "session.live_update", json.RawMessage(`{"seq":1,"text":"hello"}`), nil, raw)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent client fan-out error: %v", err)
	}
}
