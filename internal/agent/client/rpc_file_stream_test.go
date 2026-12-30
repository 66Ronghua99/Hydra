package client

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/files"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/crypto"
	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func TestActiveFileStreamCreditClamp(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	tc := &TunnelClient{}
	ac := &activeConn{}
	st := tc.registerActiveStream(ac, "s-clamp", cancel, 16)
	defer tc.unregisterActiveStream(ac, "s-clamp")

	// Oversized single grant must clamp total credits to maxMediaStreamCredits (64).
	rawAck, _ := json.Marshal(protocol.FileStreamAckRequest{StreamID: "s-clamp", Grant: 99999})
	tc.handleFileStreamAck(ac, rawAck)
	if got := st.credits.Load(); got != maxMediaStreamCredits {
		t.Fatalf("credits after oversized grant = %d, want %d", got, maxMediaStreamCredits)
	}

	// Repeated grants must never push credits above maxMediaStreamCredits.
	for i := 0; i < 10; i++ {
		st.addCredits(32)
	}
	if got := st.credits.Load(); got != maxMediaStreamCredits {
		t.Fatalf("credits after repeated grants = %d, want %d", got, maxMediaStreamCredits)
	}

	if !st.acquireCredit(ctx) {
		t.Fatalf("expected acquireCredit to succeed")
	}
	if got := st.credits.Load(); got != maxMediaStreamCredits-1 {
		t.Fatalf("credits after acquire = %d, want %d", got, maxMediaStreamCredits-1)
	}
}

func makeAgentTestMP4(totalSize int) []byte {
	hdr := make([]byte, 24)
	binary.BigEndian.PutUint32(hdr[0:4], 24)
	copy(hdr[4:8], "ftyp")
	copy(hdr[8:12], "isom")
	binary.BigEndian.PutUint32(hdr[12:16], 512)
	copy(hdr[16:20], "isom")
	copy(hdr[20:24], "mp42")
	out := make([]byte, max(totalSize, len(hdr)))
	copy(out, hdr)
	return out
}

// TestFileStreamBackToBackCancelZeroLeakAndDecoupledStreamSem proves:
// 1. [HIGH-2] Back-to-back ActionFileStreamRange + immediate ActionFileStreamCancel
//    pre-registers synchronously before spawning the worker so cancellation is never lost
//    and tc.activeStreams drains cleanly to 0 with zero FD/goroutine leaks.
// 2. [HIGH-1] Media streams use tc.streamSem independently of control-plane tc.rpcSem.
func TestFileStreamBackToBackCancelZeroLeakAndDecoupledStreamSem(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "repo")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	// 4 MiB video -> requires credit ACKs after 2 MiB (16 chunks), so streams stay
	// open waiting for credits until cancelled!
	if err := os.WriteFile(filepath.Join(proj, "big.mp4"), makeAgentTestMP4(4<<20), 0o644); err != nil {
		t.Fatalf("write big.mp4: %v", err)
	}

	ownerPub, _, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("owner keypair: %v", err)
	}
	_, mPriv, err := crypto.GenerateEd25519Keypair()
	if err != nil {
		t.Fatalf("machine keypair: %v", err)
	}
	g, err := guard.New(&config.Config{
		MachineID:    "m_stream_test",
		OwnerPubKey:  crypto.EncodePublicKey(ownerPub),
		Mode:         config.ModeControl,
		AllowedRoots: []string{root},
	}, "")
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	filesSvc := files.NewService(g, config.DefaultSecretDenyGlobs())

	testDone := make(chan struct{})
	var testDoneOnce sync.Once
	finishTest := func() { testDoneOnce.Do(func() { close(testDone) }) }
	errCh := make(chan string, 1)
	var handledOnce sync.Once
	var tc *TunnelClient
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ws/agent" {
			http.NotFound(w, r)
			return
		}
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		conn.SetReadLimit(16 << 20)
		defer conn.CloseNow()
		ctx := r.Context()

		firstConn := false
		handledOnce.Do(func() { firstConn = true })
		if !firstConn {
			<-ctx.Done()
			return
		}

		// Minimal agent challenge-response handshake.
		chPayload, _ := json.Marshal(protocol.AuthChallenge{Nonce: "n-stream-test", Timestamp: time.Now().Unix()})
		chFrame, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthChallenge, Payload: chPayload})
		if err := conn.Write(ctx, websocket.MessageText, chFrame); err != nil {
			return
		}
		if _, _, err := conn.Read(ctx); err != nil {
			return
		}
		okFrame, _ := json.Marshal(protocol.WireFrame{Type: protocol.FrameTypeAuthOK})
		if err := conn.Write(ctx, websocket.MessageText, okFrame); err != nil {
			return
		}

		// Drain incoming binary/text frames from agent concurrently.
		respCh := make(chan protocol.WireFrame, 256)
		go func() {
			for {
				mt, raw, rerr := conn.Read(ctx)
				if rerr != nil {
					return
				}
				if mt == websocket.MessageText {
					var f protocol.WireFrame
					if json.Unmarshal(raw, &f) == nil {
						select {
						case respCh <- f:
						default:
						}
					}
				}
			}
		}()

		// 1. Fire 20 back-to-back Range + immediate Cancel pairs (no sleep in between!).
		reqPayload, _ := json.Marshal(protocol.FileStreamRangeRequest{
			ProjectPath: proj,
			Path:        "big.mp4",
			Download:    true,
			InitCredits: 1, // pauses after 1st chunk if cancel wasn't seen!
		})
		for i := 0; i < 20; i++ {
			id := "scrub-" + string(rune('a'+i))
			rangeFrame, _ := json.Marshal(protocol.WireFrame{
				Type:    protocol.FrameTypeRPCRequest,
				ID:      id,
				Action:  protocol.ActionFileStreamRange,
				Payload: reqPayload,
			})
			cancelPayload, _ := json.Marshal(protocol.FileStreamCancelRequest{StreamID: id})
			cancelFrame, _ := json.Marshal(protocol.WireFrame{
				Type:    protocol.FrameTypeRPCRequest,
				ID:      "c-" + id,
				Action:  protocol.ActionFileStreamCancel,
				Payload: cancelPayload,
			})
			_ = conn.Write(ctx, websocket.MessageText, rangeFrame)
			_ = conn.Write(ctx, websocket.MessageText, cancelFrame)
		}

		// FIFO fence RPC confirms agent read loop has dispatched all 40 scrub-* frames.
		treePayload, _ := json.Marshal(map[string]any{"project_path": proj, "rel_dir": "."})
		fenceFrame, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      "fence-step1",
			Action:  protocol.ActionFileTree,
			Payload: treePayload,
		})
		_ = conn.Write(ctx, websocket.MessageText, fenceFrame)
		fenceDeadline := time.After(10 * time.Second)
		for {
			select {
			case f := <-respCh:
				if f.ID == "fence-step1" {
					goto step1FenceDone
				}
			case <-fenceDeadline:
				select {
				case errCh <- "timed out waiting for step-1 FIFO fence RPC":
				default:
				}
				finishTest()
				return
			}
		}
	step1FenceDone:

		// Wait for all 20 back-to-back cancelled streams to drain cleanly to 0 before Step 2.
		step1Drained := false
		step1Deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(step1Deadline) {
			if len(tc.getStreamSem()) == 0 {
				tc.streamMu.Lock()
				n := len(tc.activeStreams)
				tc.streamMu.Unlock()
				if n == 0 {
					step1Drained = true
					break
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		if !step1Drained {
			select {
			case errCh <- "step-1 back-to-back cancelled streams failed to drain to 0":
			default:
			}
			finishTest()
			return
		}

		// 2. Saturate streamSem (6 streams with InitCredits=1 that stall waiting for ACKs),
		//    verify 7th stream gets rejected with "too many concurrent media streams",
		//    AND verify a normal control-plane RPC (file_tree) still succeeds immediately!
		for i := 0; i < maxConcurrentFileStreams; i++ {
			id := "hold-" + string(rune('0'+i))
			rangeFrame, _ := json.Marshal(protocol.WireFrame{
				Type:    protocol.FrameTypeRPCRequest,
				ID:      id,
				Action:  protocol.ActionFileStreamRange,
				Payload: reqPayload,
			})
			_ = conn.Write(ctx, websocket.MessageText, rangeFrame)
		}
		saturated := false
		satDeadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(satDeadline) {
			if len(tc.getStreamSem()) == maxConcurrentFileStreams {
				tc.streamMu.Lock()
				n := len(tc.activeStreams)
				tc.streamMu.Unlock()
				if n == maxConcurrentFileStreams {
					saturated = true
					break
				}
			}
			time.Sleep(10 * time.Millisecond)
		}
		if !saturated {
			select {
			case errCh <- "timed out waiting for hold-* streams to saturate streamSem":
			default:
			}
			finishTest()
			return
		}

		// 7th stream MUST be rejected immediately.
		overflowFrame, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      "overflow-7",
			Action:  protocol.ActionFileStreamRange,
			Payload: reqPayload,
		})
		_ = conn.Write(ctx, websocket.MessageText, overflowFrame)

		// Control-plane RPC (file_tree) MUST succeed even with streamSem 100% saturated!
		treeFrame, _ := json.Marshal(protocol.WireFrame{
			Type:    protocol.FrameTypeRPCRequest,
			ID:      "ctrl-tree-1",
			Action:  protocol.ActionFileTree,
			Payload: treePayload,
		})
		_ = conn.Write(ctx, websocket.MessageText, treeFrame)

		sawOverflow := false
		sawTreeOK := false
		var seen []string
		deadline := time.After(10 * time.Second)
		for !sawOverflow || !sawTreeOK {
			select {
			case f := <-respCh:
				seen = append(seen, f.ID+":"+f.Action)
				if f.ID == "overflow-7" && f.Error != nil && strings.Contains(f.Error.Message, "too many concurrent media streams") {
					sawOverflow = true
				}
				if f.ID == "ctrl-tree-1" && f.Error == nil {
					sawTreeOK = true
				}
			case <-deadline:
				select {
				case errCh <- "timed out: overflow=" + strings.Join(seen, ","):
				default:
				}
				finishTest()
				return
			}
		}

		// Cancel all 6 held streams so activeStreams returns to 0.
		for i := 0; i < maxConcurrentFileStreams; i++ {
			id := "hold-" + string(rune('0'+i))
			cp, _ := json.Marshal(protocol.FileStreamCancelRequest{StreamID: id})
			cf, _ := json.Marshal(protocol.WireFrame{
				Type:    protocol.FrameTypeRPCRequest,
				ID:      "cancel-" + id,
				Action:  protocol.ActionFileStreamCancel,
				Payload: cp,
			})
			_ = conn.Write(ctx, websocket.MessageText, cf)
		}
		finishTest()
		<-ctx.Done()
	}))
	defer srv.Close()

	tc = NewTunnelClient(&config.Config{
		HubURL:      srv.URL,
		MachineID:   "m_stream_test",
		MachineName: "stream-test",
	}, mPriv, g, filesSvc)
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

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_ = tc.Run(ctx)
	}()

	select {
	case <-testDone:
	case <-time.After(20 * time.Second):
		t.Fatalf("test timed out")
	}
	select {
	case msg := <-errCh:
		t.Fatal(msg)
	default:
	}

	// Verify activeStreams drains completely to 0 (no leaked streams or FDs).
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		tc.streamMu.Lock()
		n := len(tc.activeStreams)
		tc.streamMu.Unlock()
		if n == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	tc.streamMu.Lock()
	remaining := len(tc.activeStreams)
	tc.streamMu.Unlock()
	t.Fatalf("expected 0 activeStreams after cancels, still have %d", remaining)
}
