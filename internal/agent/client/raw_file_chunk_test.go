package client

import (
	"bytes"
	"context"
	cryptorand "crypto/rand"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestTunnelClientRPCTimeoutForFileActions(t *testing.T) {
	tc := &TunnelClient{}
	if got := tc.rpcTimeoutForAction(protocol.ActionFileReadRaw); got != 90*time.Second {
		t.Fatalf("ActionFileReadRaw timeout = %v, want 90s", got)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionFileRead); got != 60*time.Second {
		t.Fatalf("ActionFileRead timeout = %v, want 60s", got)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionFileTree); got != 45*time.Second {
		t.Fatalf("ActionFileTree timeout = %v, want 45s", got)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionFileDelete); got != 45*time.Second {
		t.Fatalf("ActionFileDelete timeout = %v, want 45s", got)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionSelfUpdate); got != selfUpdateRPCTimeout {
		t.Fatalf("ActionSelfUpdate timeout = %v, want %v", got, selfUpdateRPCTimeout)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionListSessions); got != rpcTimeout {
		t.Fatalf("default timeout = %v, want %v", got, rpcTimeout)
	}

	tc.rpcTimeoutOverride = 123 * time.Millisecond
	if got := tc.rpcTimeoutForAction(protocol.ActionFileReadRaw); got != 123*time.Millisecond {
		t.Fatalf("override ActionFileReadRaw timeout = %v, want 123ms", got)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionFileRead); got != 123*time.Millisecond {
		t.Fatalf("override ActionFileRead timeout = %v, want 123ms", got)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionFileTree); got != 123*time.Millisecond {
		t.Fatalf("override ActionFileTree timeout = %v, want 123ms", got)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionFileDelete); got != 123*time.Millisecond {
		t.Fatalf("override ActionFileDelete timeout = %v, want 123ms", got)
	}
	if got := tc.rpcTimeoutForAction(protocol.ActionSelfUpdate); got != selfUpdateRPCTimeout {
		t.Fatalf("ActionSelfUpdate must ignore rpcTimeoutOverride, got %v", got)
	}
}

func TestHandleFileReadRawChunkedLegacyCompatAndInterleaving(t *testing.T) {
	const machineID = "m_chunked_raw"
	cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
	srv, acceptedCh := newMockAgentWSServer(t, machineID, mPub, &websocket.AcceptOptions{
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	cfg.HubURL = srv.URL

	projRoot := cfg.AllowedRoots[0]
	// 1 MiB + 1234 B PDF -> 9 chunks of <= 128 KiB.
	const pdfSize = (1 << 20) + 1234
	pdfBytes := make([]byte, pdfSize)
	copy(pdfBytes, "%PDF-1.7\n%chunked wire test\n")
	for i := 64; i < len(pdfBytes); i++ {
		pdfBytes[i] = byte((i*29 + 7) & 0xff)
	}
	if err := os.WriteFile(filepath.Join(projRoot, "main.pdf"), pdfBytes, 0o644); err != nil {
		t.Fatalf("write main.pdf: %v", err)
	}
	// Small PNG (<= 128 KiB) must still send a single frame even when Chunked=true.
	pngBytes := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, bytes.Repeat([]byte{0x42}, 512)...)
	if err := os.WriteFile(filepath.Join(projRoot, "small.png"), pngBytes, 0o644); err != nil {
		t.Fatalf("write small.png: %v", err)
	}

	g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	filesSvc := files.NewService(g, config.DefaultSecretDenyGlobs())
	tc := NewTunnelClient(cfg, mPriv, g, filesSvc)
	tc.RegisterRead(protocol.ActionFileTree, fileTreeRPCTimeout, func(_ context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		var p struct {
			ProjectPath string `json:"project_path"`
			RelDir      string `json:"rel_dir"`
		}
		_ = json.Unmarshal(raw, &p)
		entries, rpcErr := filesSvc.ListTree(p.ProjectPath, p.RelDir, false)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return map[string]any{"entries": entries}, nil
	})
	tc.initialBackoffOverride = 20 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- tc.Run(ctx) }()

	var mac *mockAgentConn
	select {
	case mac = <-acceptedCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for TunnelClient handshake")
	}
	defer close(mac.done)

	sendRawReq := func(id, path string, chunked bool) {
		t.Helper()
		payload, _ := json.Marshal(protocol.FileReadRawRequest{
			ProjectPath: projRoot,
			Path:        path,
			Chunked:     chunked,
		})
		b, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      id,
			Action:  protocol.ActionFileReadRaw,
			Payload: payload,
		})
		wctx, wcancel := context.WithTimeout(ctx, 2*time.Second)
		defer wcancel()
		if err := mac.conn.Write(wctx, websocket.MessageText, b); err != nil {
			t.Fatalf("write %s: %v", id, err)
		}
	}

	// 1. Chunked=true on > 128 KiB PDF sends 9 chunks of <= 128 KiB with sequential ChunkIndex.
	sendRawReq("req-chunked-pdf", "main.pdf", true)
	wantChunks := (pdfSize + protocol.RawFileChunkSize - 1) / protocol.RawFileChunkSize
	if wantChunks != 9 {
		t.Fatalf("expected 9 chunks, got %d", wantChunks)
	}
	var assembled []byte
	var firstETag string
	for i := 0; i < wantChunks; i++ {
		rctx, rcancel := context.WithTimeout(ctx, 3*time.Second)
		msgType, raw, err := mac.conn.Read(rctx)
		rcancel()
		if err != nil {
			t.Fatalf("read chunk %d: %v", i, err)
		}
		if msgType != websocket.MessageBinary {
			t.Fatalf("chunk %d: expected binary message, got %v (%s)", i, msgType, string(raw))
		}
		hdr, body, err := protocol.DecodeRawFileFrame(raw)
		if err != nil {
			t.Fatalf("DecodeRawFileFrame chunk %d: %v", i, err)
		}
		if hdr.ID != "req-chunked-pdf" || hdr.ChunkIndex != i || hdr.TotalChunks != wantChunks || hdr.Size != pdfSize || hdr.MIMEType != "application/pdf" {
			t.Fatalf("chunk %d unexpected header: %+v", i, hdr)
		}
		if len(body) > protocol.RawFileChunkSize {
			t.Fatalf("chunk %d body %d exceeds RawFileChunkSize %d", i, len(body), protocol.RawFileChunkSize)
		}
		if i == 0 {
			firstETag = hdr.ETag
		} else if hdr.ETag != firstETag {
			t.Fatalf("chunk %d ETag mismatch: got %q want %q", i, hdr.ETag, firstETag)
		}
		assembled = append(assembled, body...)
	}
	if !bytes.Equal(assembled, pdfBytes) {
		t.Fatalf("reassembled chunked PDF mismatch")
	}

	// 2. Chunked=false (legacy Hub compatibility) sends a single HYB1 frame with TotalChunks=0.
	sendRawReq("req-legacy-pdf", "main.pdf", false)
	rctx, rcancel := context.WithTimeout(ctx, 3*time.Second)
	msgType, rawLegacy, err := mac.conn.Read(rctx)
	rcancel()
	if err != nil {
		t.Fatalf("read legacy frame: %v", err)
	}
	if msgType != websocket.MessageBinary {
		t.Fatalf("expected binary frame for legacy request, got %v", msgType)
	}
	legacyHdr, legacyBody, err := protocol.DecodeRawFileFrame(rawLegacy)
	if err != nil {
		t.Fatalf("DecodeRawFileFrame legacy: %v", err)
	}
	if legacyHdr.ID != "req-legacy-pdf" || legacyHdr.TotalChunks != 0 || legacyHdr.ChunkIndex != 0 || !bytes.Equal(legacyBody, pdfBytes) {
		t.Fatalf("unexpected legacy single frame: hdr=%+v len=%d", legacyHdr, len(legacyBody))
	}

	// 3. Chunked=true on small PNG (<= 128 KiB) sends a single HYB1 frame with TotalChunks=0.
	sendRawReq("req-small-png", "small.png", true)
	rctx2, rcancel2 := context.WithTimeout(ctx, 3*time.Second)
	msgType, rawSmall, err := mac.conn.Read(rctx2)
	rcancel2()
	if err != nil {
		t.Fatalf("read small png frame: %v", err)
	}
	if msgType != websocket.MessageBinary {
		t.Fatalf("expected binary frame for small png, got %v", msgType)
	}
	smallHdr, smallBody, err := protocol.DecodeRawFileFrame(rawSmall)
	if err != nil {
		t.Fatalf("DecodeRawFileFrame small png: %v", err)
	}
	if smallHdr.ID != "req-small-png" || smallHdr.TotalChunks != 0 || smallHdr.ChunkIndex != 0 || !bytes.Equal(smallBody, pngBytes) {
		t.Fatalf("unexpected small png single frame: hdr=%+v len=%d", smallHdr, len(smallBody))
	}

	// 4. Verify concurrent file_tree (highPri) and Ping interleave during a multi-chunk
	//    transfer (bulk) under the 2-lane control-priority writer.
	_ = waitForActiveConn(t, tc, 2*time.Second)
	resumeWrites := tc.PauseActiveWritesForTest()
	sendRawReq("req-interleave-pdf", "main.pdf", true)
	treePayload, _ := json.Marshal(map[string]any{"project_path": projRoot})
	treeReqBytes, _ := json.Marshal(protocol.WireFrame{
		Type:    protocol.FrameTypeRPCRequest,
		ID:      "req-interleave-tree",
		Action:  protocol.ActionFileTree,
		Payload: treePayload,
	})
	if err := mac.conn.Write(ctx, websocket.MessageText, treeReqBytes); err != nil {
		resumeWrites()
		t.Fatalf("write file_tree RPC: %v", err)
	}
	time.Sleep(30 * time.Millisecond)
	resumeWrites()

	pingDone := make(chan error, 1)
	go func() {
		pctx, pcancel := context.WithTimeout(ctx, 2*time.Second)
		defer pcancel()
		pingDone <- mac.conn.Ping(pctx)
	}()

	gotTree := false
	gotChunks := 0
	for gotChunks < wantChunks || !gotTree {
		rctx3, rcancel3 := context.WithTimeout(ctx, 3*time.Second)
		mt, data, err := mac.conn.Read(rctx3)
		rcancel3()
		if err != nil {
			t.Fatalf("read interleaved frame (chunks=%d gotTree=%v): %v", gotChunks, gotTree, err)
		}
		if mt == websocket.MessageBinary {
			hdr, _, decErr := protocol.DecodeRawFileFrame(data)
			if decErr != nil {
				t.Fatalf("DecodeRawFileFrame interleaved: %v", decErr)
			}
			if hdr.ID == "req-interleave-pdf" {
				gotChunks++
			}
			continue
		}
		var wf protocol.WireFrame
		if err := json.Unmarshal(data, &wf); err == nil && wf.ID == "req-interleave-tree" {
			if wf.Error != nil {
				t.Fatalf("file_tree returned error: %+v", wf.Error)
			}
			gotTree = true
		}
	}
	if err := <-pingDone; err != nil {
		t.Fatalf("concurrent Ping during chunked transfer failed: %v", err)
	}

	cancel()
	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("TunnelClient.Run did not exit cleanly")
	}
}

func startSlowAgentUploadProxy(t *testing.T, upstreamAddr string, stepBytes int, stepDelay time.Duration) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen slow upload proxy: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			c, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			go func(clientConn net.Conn) {
				defer clientConn.Close()
				up, dialErr := net.Dial("tcp", upstreamAddr)
				if dialErr != nil {
					return
				}
				defer up.Close()
				var wg sync.WaitGroup
				wg.Add(2)
				go func() {
					defer wg.Done()
					buf := make([]byte, stepBytes)
					for {
						n, rErr := clientConn.Read(buf)
						if n > 0 {
							if _, wErr := up.Write(buf[:n]); wErr != nil {
								return
							}
							if n >= stepBytes/2 {
								time.Sleep(stepDelay)
							}
						}
						if rErr != nil {
							return
						}
					}
				}()
				go func() {
					defer wg.Done()
					_, _ = io.Copy(clientConn, up)
				}()
				wg.Wait()
			}(c)
		}
	}()
	return "http://" + ln.Addr().String()
}

func TestHandleFileReadRawMidStreamRPCTimeoutKeepsTunnelAlive(t *testing.T) {
	const machineID = "m_chunk_timeout_keepalive"
	cfg, mPub, mPriv := newTestTunnelConfig(t, "", machineID)
	srv, acceptedCh := newMockAgentWSServer(t, machineID, mPub, &websocket.AcceptOptions{
		CompressionMode: websocket.CompressionNoContextTakeover,
	})
	// Route TunnelClient through a slow upload proxy so rpcCtx expires mid-transfer
	// (including while an in-flight chunk is flushing) without ever tearing down the WS.
	proxyURL := startSlowAgentUploadProxy(t, srv.Listener.Addr().String(), 16<<10, 10*time.Millisecond)
	cfg.HubURL = proxyURL

	projRoot := cfg.AllowedRoots[0]
	// 1 MiB random incompressible PDF -> 8 chunks of 128 KiB (~640ms total over proxy).
	const pdfSize = 1 << 20
	pdfBytes := make([]byte, pdfSize)
	copy(pdfBytes, "%PDF-1.7\n%midstream timeout keepalive test\n")
	if _, err := cryptorand.Read(pdfBytes[64:]); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	if err := os.WriteFile(filepath.Join(projRoot, "slow.pdf"), pdfBytes, 0o644); err != nil {
		t.Fatalf("write slow.pdf: %v", err)
	}

	g, err := guard.New(cfg, filepath.Join(t.TempDir(), "audit.jsonl"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	filesSvc := files.NewService(g, config.DefaultSecretDenyGlobs())
	tc := NewTunnelClient(cfg, mPriv, g, filesSvc)
	tc.RegisterRead(protocol.ActionFileTree, fileTreeRPCTimeout, func(_ context.Context, raw json.RawMessage) (any, *protocol.RPCError) {
		var p struct {
			ProjectPath string `json:"project_path"`
			RelDir      string `json:"rel_dir"`
		}
		_ = json.Unmarshal(raw, &p)
		entries, rpcErr := filesSvc.ListTree(p.ProjectPath, p.RelDir, false)
		if rpcErr != nil {
			return nil, rpcErr
		}
		return map[string]any{"entries": entries}, nil
	})
	tc.rpcTimeoutOverride = 70 * time.Millisecond
	tc.initialBackoffOverride = 20 * time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	runDone := make(chan error, 1)
	go func() { runDone <- tc.Run(ctx) }()

	var mac *mockAgentConn
	select {
	case mac = <-acceptedCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for TunnelClient handshake")
	}
	defer close(mac.done)

	initialActive := waitForActiveConn(t, tc, 2*time.Second)

	// Start chunked file_read_raw that will expire mid-stream after 70ms.
	payload, _ := json.Marshal(protocol.FileReadRawRequest{
		ProjectPath: projRoot,
		Path:        "slow.pdf",
		Chunked:     true,
	})
	rawReqBytes, _ := json.Marshal(protocol.WireFrame{
		Type:    protocol.FrameTypeRPCRequest,
		ID:      "req-slow-timeout",
		Action:  protocol.ActionFileReadRaw,
		Payload: payload,
	})
	if err := mac.conn.Write(ctx, websocket.MessageText, rawReqBytes); err != nil {
		t.Fatalf("write file_read_raw: %v", err)
	}

	// Read frames in background so Pong control frames are handled and we can count chunks.
	type readEvent struct {
		chunks int
		treeOK bool
		err    error
	}
	treeDone := make(chan readEvent, 1)
	chunksSeen := 0
	var chunksMu sync.Mutex
	readDone := make(chan error, 1)
	readCtx, readCancel := context.WithCancel(ctx)
	defer readCancel()
	go func() {
		for {
			mt, data, rErr := mac.conn.Read(readCtx)
			if rErr != nil {
				readDone <- rErr
				return
			}
			if mt == websocket.MessageBinary {
				hdr, _, decErr := protocol.DecodeRawFileFrame(data)
				if decErr == nil && hdr.ID == "req-slow-timeout" {
					chunksMu.Lock()
					chunksSeen++
					chunksMu.Unlock()
				}
				continue
			}
			var wf protocol.WireFrame
			if json.Unmarshal(data, &wf) == nil && wf.ID == "req-post-timeout-tree" {
				treeDone <- readEvent{treeOK: wf.Error == nil}
			}
		}
	}()

	// Wait past the 70ms rpcTimeoutOverride + allow any single in-flight 128 KiB chunk to flush.
	time.Sleep(220 * time.Millisecond)

	// The exact same WebSocket connection must remain alive (no reconnect).
	tc.mu.Lock()
	afterActive := tc.active
	tc.mu.Unlock()
	if afterActive != initialActive {
		t.Fatalf("expected active tunnel connection to survive mid-stream file_read_raw rpcCtx timeout without reconnecting")
	}
	select {
	case <-acceptedCh:
		t.Fatalf("unexpected reconnect occurred after per-RPC file_read_raw timeout")
	default:
	}

	// Verify chunk streaming aborted early instead of sending all 8 chunks.
	chunksMu.Lock()
	gotChunks := chunksSeen
	chunksMu.Unlock()
	if gotChunks >= 8 {
		t.Fatalf("expected chunked transfer to abort before all 8 chunks on 70ms rpcCtx timeout, got %d chunks", gotChunks)
	}

	// Verify immediate Ping and file_tree RPC succeed on the exact same tunnel connection.
	pctx, pcancel := context.WithTimeout(ctx, 2*time.Second)
	pingErr := mac.conn.Ping(pctx)
	pcancel()
	if pingErr != nil {
		t.Fatalf("Ping after mid-stream file_read_raw timeout failed: %v", pingErr)
	}

	// Give subsequent file_tree normal room to complete.
	treePayload, _ := json.Marshal(map[string]any{"project_path": projRoot})
	treeReqBytes, _ := json.Marshal(protocol.WireFrame{
		Type:    protocol.FrameTypeRPCRequest,
		ID:      "req-post-timeout-tree",
		Action:  protocol.ActionFileTree,
		Payload: treePayload,
	})
	if err := mac.conn.Write(ctx, websocket.MessageText, treeReqBytes); err != nil {
		t.Fatalf("write post-timeout file_tree: %v", err)
	}
	select {
	case ev := <-treeDone:
		if !ev.treeOK {
			t.Fatalf("post-timeout file_tree returned RPC error")
		}
	case rErr := <-readDone:
		t.Fatalf("tunnel closed unexpectedly while awaiting post-timeout file_tree: %v", rErr)
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for post-timeout file_tree response")
	}

	// Confirm still the exact same activeConn with zero reconnects.
	tc.mu.Lock()
	finalActive := tc.active
	tc.mu.Unlock()
	if finalActive != initialActive {
		t.Fatalf("tunnel reconnected unexpectedly during post-timeout checks")
	}

	readCancel()
	cancel()
	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		t.Fatalf("TunnelClient.Run did not exit cleanly")
	}
}
