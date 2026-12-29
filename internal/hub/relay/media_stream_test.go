package relay

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/66Ronghua99/Hydra/internal/protocol"
	"github.com/coder/websocket"
)

func makeStreamTestMP4(totalSize int) []byte {
	hdr := make([]byte, 24)
	binary.BigEndian.PutUint32(hdr[0:4], 24)
	copy(hdr[4:8], "ftyp")
	copy(hdr[8:12], "isom")
	binary.BigEndian.PutUint32(hdr[12:16], 512)
	copy(hdr[16:20], "isom")
	copy(hdr[20:24], "mp42")
	if totalSize <= len(hdr) {
		return hdr
	}
	out := make([]byte, totalSize)
	copy(out, hdr)
	for i := len(hdr); i < len(out); i++ {
		out[i] = byte((i*31 + 17) & 0xff)
	}
	return out
}

func makeStreamTestMOV(totalSize int) []byte {
	hdr := make([]byte, 20)
	binary.BigEndian.PutUint32(hdr[0:4], 20)
	copy(hdr[4:8], "ftyp")
	copy(hdr[8:12], "qt  ")
	copy(hdr[16:20], "qt  ")
	out := make([]byte, max(totalSize, len(hdr)))
	copy(out, hdr)
	for i := len(hdr); i < len(out); i++ {
		out[i] = byte(i & 0xff)
	}
	return out
}

func makeStreamTestWebM(totalSize int) []byte {
	hdr := []byte{
		0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01,
		0x42, 0x82, 0x84, 'w', 'e', 'b', 'm',
	}
	out := make([]byte, max(totalSize, len(hdr)))
	copy(out, hdr)
	for i := len(hdr); i < len(out); i++ {
		out[i] = byte((i * 13) & 0xff)
	}
	return out
}

func issueTestMediaTicket(t *testing.T, srvURL string, cookies []*http.Cookie, machineID, projectPath, filePath string) string {
	t.Helper()
	body, _ := json.Marshal(map[string]string{
		"project_path": projectPath,
		"path":         filePath,
	})
	req, _ := http.NewRequest(http.MethodPost, srvURL+"/api/machines/"+machineID+"/files/media-ticket", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", srvURL)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	for _, c := range cookies {
		req.AddCookie(c)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("issue media ticket: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("media-ticket status=%d, body=%s", resp.StatusCode, string(raw))
	}
	var out struct {
		Ticket    string `json:"ticket"`
		ExpiresAt int64  `json:"expires_at"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode media-ticket: %v", err)
	}
	if out.Ticket == "" || out.ExpiresAt <= time.Now().Unix() {
		t.Fatalf("invalid media-ticket response: %+v", out)
	}
	return out.Ticket
}

func TestMediaTicketStoreLifecycleAndEviction(t *testing.T) {
	now := time.Date(2026, 12, 27, 14, 0, 0, 0, time.UTC)
	st := newMediaTicketStore()
	st.now = func() time.Time { return now }
	st.ttl = 5 * time.Minute
	st.maxEntries = 3

	t1, err := st.Issue("dev1", "m1", "/proj", "a.mp4")
	if err != nil {
		t.Fatalf("Issue t1: %v", err)
	}
	now = now.Add(time.Second)
	t2, _ := st.Issue("dev1", "m1", "/proj", "b.mp4")
	now = now.Add(time.Second)
	t3, _ := st.Issue("dev2", "m1", "/proj", "c.mp4")

	// 4th ticket evicts oldest (t1).
	now = now.Add(time.Second)
	t4, _ := st.Issue("dev2", "m1", "/proj", "d.mp4")

	if _, ok := st.Lookup(t1.Token); ok {
		t.Fatalf("expected oldest ticket t1 evicted")
	}
	if _, ok := st.Lookup(t2.Token); !ok {
		t.Fatalf("expected t2 alive")
	}
	if _, ok := st.Lookup(t4.Token); !ok {
		t.Fatalf("expected t4 alive")
	}

	// RevokeDevice("dev2") removes t3 and t4 but preserves dev1's t2.
	st.RevokeDevice("dev2")
	if _, ok := st.Lookup(t3.Token); ok {
		t.Fatalf("expected dev2 t3 revoked")
	}
	if _, ok := st.Lookup(t4.Token); ok {
		t.Fatalf("expected dev2 t4 revoked")
	}
	if _, ok := st.Lookup(t2.Token); !ok {
		t.Fatalf("expected dev1 t2 unaffected")
	}

	// TTL expiry removes t2.
	now = now.Add(6 * time.Minute)
	if _, ok := st.Lookup(t2.Token); ok {
		t.Fatalf("expected expired t2 rejected")
	}
}

func TestMediaStreamFullStackRangeDownloadAndSecurity(t *testing.T) {
	env, machineID, projDir, outsideDir := newFullStackRawFileEnv(t)
	cookies := env.loginOwner(t)

	// 5 MiB MP4 (> 4 MiB default playback window and > 2 MiB initial credit budget -> exercises ACKs!).
	mp4Bytes := makeStreamTestMP4(5 << 20)
	movBytes := makeStreamTestMOV(300 << 10)
	webmBytes := makeStreamTestWebM(256 << 10)
	if err := os.WriteFile(filepath.Join(projDir, "big.mp4"), mp4Bytes, 0o644); err != nil {
		t.Fatalf("write big.mp4: %v", err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "clip.mov"), movBytes, 0o644); err != nil {
		t.Fatalf("write clip.mov: %v", err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "demo.webm"), webmBytes, 0o644); err != nil {
		t.Fatalf("write demo.webm: %v", err)
	}
	if err := os.WriteFile(filepath.Join(projDir, "fake.mp4"), []byte("<html><script>alert(1)</script></html>"), 0o644); err != nil {
		t.Fatalf("write fake.mp4: %v", err)
	}
	if err := os.WriteFile(filepath.Join(projDir, ".env"), []byte("SECRET=1\n"), 0o644); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	outsideMP4 := filepath.Join(outsideDir, "secret.mp4")
	if err := os.WriteFile(outsideMP4, makeStreamTestMP4(4096), 0o644); err != nil {
		t.Fatalf("write outside mp4: %v", err)
	}
	if err := os.Symlink(outsideMP4, filepath.Join(projDir, "escape.mp4")); err != nil {
		t.Fatalf("symlink escape.mp4: %v", err)
	}

	httpClient := &http.Client{
		Transport: &http.Transport{DisableCompression: true},
	}

	mp4Ticket := issueTestMediaTicket(t, env.srv.URL, cookies, machineID, projDir, "big.mp4")
	streamURL := env.srv.URL + "/api/machines/" + machineID + "/files/stream?ticket=" + url.QueryEscape(mp4Ticket)

	// 1. HEAD metadata probe (no body).
	headReq, _ := http.NewRequest(http.MethodHead, streamURL, nil)
	headReq.Header.Set("Sec-Fetch-Site", "same-origin")
	headReq.Header.Set("Sec-Fetch-Dest", "empty")
	headResp, err := httpClient.Do(headReq)
	if err != nil {
		t.Fatalf("HEAD stream: %v", err)
	}
	headBody, _ := io.ReadAll(headResp.Body)
	_ = headResp.Body.Close()
	if headResp.StatusCode != http.StatusOK {
		t.Fatalf("HEAD status=%d, want 200", headResp.StatusCode)
	}
	if len(headBody) != 0 {
		t.Fatalf("HEAD expected empty body, got %d bytes", len(headBody))
	}
	if headResp.Header.Get("Content-Type") != "video/mp4" {
		t.Fatalf("HEAD Content-Type=%q, want video/mp4", headResp.Header.Get("Content-Type"))
	}
	if headResp.Header.Get("Accept-Ranges") != "bytes" {
		t.Fatalf("HEAD Accept-Ranges=%q, want bytes", headResp.Header.Get("Accept-Ranges"))
	}
	if headResp.Header.Get("Content-Length") != strconv.Itoa(len(mp4Bytes)) {
		t.Fatalf("HEAD Content-Length=%q, want %d", headResp.Header.Get("Content-Length"), len(mp4Bytes))
	}
	if headResp.Header.Get("Cross-Origin-Resource-Policy") != "same-origin" ||
		headResp.Header.Get("X-Content-Type-Options") != "nosniff" ||
		headResp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("HEAD missing defense headers: %+v", headResp.Header)
	}

	// 2. Safari probe Range: bytes=0-1 (206, 2 bytes, no gzip).
	safariReq, _ := http.NewRequest(http.MethodGet, streamURL, nil)
	safariReq.Header.Set("Range", "bytes=0-1")
	safariReq.Header.Set("Accept-Encoding", "gzip")
	safariReq.Header.Set("Sec-Fetch-Site", "same-origin")
	safariReq.Header.Set("Sec-Fetch-Dest", "video")
	safariResp, err := httpClient.Do(safariReq)
	if err != nil {
		t.Fatalf("Safari probe: %v", err)
	}
	safariBody, _ := io.ReadAll(safariResp.Body)
	_ = safariResp.Body.Close()
	if safariResp.StatusCode != http.StatusPartialContent {
		t.Fatalf("Safari status=%d, want 206", safariResp.StatusCode)
	}
	if safariResp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("stream must bypass gzip, got Content-Encoding=%q", safariResp.Header.Get("Content-Encoding"))
	}
	if safariResp.Header.Get("Content-Range") != "bytes 0-1/"+strconv.Itoa(len(mp4Bytes)) {
		t.Fatalf("Safari Content-Range=%q", safariResp.Header.Get("Content-Range"))
	}
	if !bytes.Equal(safariBody, mp4Bytes[0:2]) {
		t.Fatalf("Safari body mismatch: got %x want %x", safariBody, mp4Bytes[0:2])
	}

	// 3. Mid-file seek Range: bytes=100000-299999 (multi-chunk).
	midReq, _ := http.NewRequest(http.MethodGet, streamURL, nil)
	midReq.Header.Set("Range", "bytes=100000-299999")
	midReq.Header.Set("Sec-Fetch-Site", "same-origin")
	midReq.Header.Set("Sec-Fetch-Dest", "video")
	midResp, err := httpClient.Do(midReq)
	if err != nil {
		t.Fatalf("mid seek: %v", err)
	}
	midBody, _ := io.ReadAll(midResp.Body)
	_ = midResp.Body.Close()
	if midResp.StatusCode != http.StatusPartialContent {
		t.Fatalf("mid seek status=%d, want 206", midResp.StatusCode)
	}
	if !bytes.Equal(midBody, mp4Bytes[100000:300000]) {
		t.Fatalf("mid seek body mismatch (got %d bytes)", len(midBody))
	}

	// 4. Open-ended Range: bytes=0- on 5 MiB MP4 caps at 4 MiB and streams via flow-control ACKs.
	openReq, _ := http.NewRequest(http.MethodGet, streamURL, nil)
	openReq.Header.Set("Range", "bytes=0-")
	openReq.Header.Set("Sec-Fetch-Site", "same-origin")
	openReq.Header.Set("Sec-Fetch-Dest", "video")
	openResp, err := httpClient.Do(openReq)
	if err != nil {
		t.Fatalf("open range: %v", err)
	}
	openBody, _ := io.ReadAll(openResp.Body)
	_ = openResp.Body.Close()
	if openResp.StatusCode != http.StatusPartialContent {
		t.Fatalf("open range status=%d, want 206", openResp.StatusCode)
	}
	wantWindow := protocol.DefaultMediaRangeWindowBytes
	if len(openBody) != wantWindow {
		t.Fatalf("open range len=%d, want %d", len(openBody), wantWindow)
	}
	if !bytes.Equal(openBody, mp4Bytes[:wantWindow]) {
		t.Fatalf("open range bytes mismatch")
	}

	// 5. Full streaming download (?download=1) on 5 MiB MP4 (40 chunks -> exercises multiple ACK rounds).
	dlReq, _ := http.NewRequest(http.MethodGet, streamURL+"&download=1", nil)
	dlReq.Header.Set("Accept-Encoding", "gzip")
	dlReq.Header.Set("Sec-Fetch-Site", "same-origin")
	dlReq.Header.Set("Sec-Fetch-Mode", "navigate")
	dlReq.Header.Set("Sec-Fetch-Dest", "document")
	dlResp, err := httpClient.Do(dlReq)
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	dlBody, _ := io.ReadAll(dlResp.Body)
	_ = dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK {
		t.Fatalf("download status=%d, want 200", dlResp.StatusCode)
	}
	if dlResp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("download must bypass gzip, got %q", dlResp.Header.Get("Content-Encoding"))
	}
	cd := dlResp.Header.Get("Content-Disposition")
	if !strings.HasPrefix(cd, "attachment;") || !strings.Contains(cd, `filename="big.mp4"`) {
		t.Fatalf("unexpected Content-Disposition=%q", cd)
	}
	if !bytes.Equal(dlBody, mp4Bytes) {
		t.Fatalf("download body mismatch: got %d bytes, want %d", len(dlBody), len(mp4Bytes))
	}

	// 6. Out-of-bounds Range -> 416 with Content-Range: bytes */<total>.
	oobReq, _ := http.NewRequest(http.MethodGet, streamURL, nil)
	oobReq.Header.Set("Range", "bytes=99999999-")
	oobReq.Header.Set("Sec-Fetch-Site", "same-origin")
	oobReq.Header.Set("Sec-Fetch-Dest", "video")
	oobResp, err := httpClient.Do(oobReq)
	if err != nil {
		t.Fatalf("oob range: %v", err)
	}
	_ = oobResp.Body.Close()
	if oobResp.StatusCode != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("oob range status=%d, want 416", oobResp.StatusCode)
	}
	if got := oobResp.Header.Get("Content-Range"); got != "bytes */"+strconv.Itoa(len(mp4Bytes)) {
		t.Fatalf("416 Content-Range=%q", got)
	}

	// 7. QuickTime .mov and WebM .webm succeed with canonical MIME.
	for _, tc := range []struct {
		file string
		mime string
		want []byte
	}{
		{"clip.mov", "video/quicktime", movBytes},
		{"demo.webm", "video/webm", webmBytes},
	} {
		tok := issueTestMediaTicket(t, env.srv.URL, cookies, machineID, projDir, tc.file)
		req, _ := http.NewRequest(http.MethodGet, env.srv.URL+"/api/machines/"+machineID+"/files/stream?ticket="+url.QueryEscape(tok), nil)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Dest", "video")
		resp, err := httpClient.Do(req)
		if err != nil {
			t.Fatalf("%s request: %v", tc.file, err)
		}
		got, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != tc.mime {
			t.Fatalf("%s: status=%d ct=%q, want 200 %q", tc.file, resp.StatusCode, resp.Header.Get("Content-Type"), tc.mime)
		}
		if !bytes.Equal(got, tc.want) {
			t.Fatalf("%s: body mismatch", tc.file)
		}
	}

	// 8. Security rejections: fake .mp4 (415), .env (403), symlink escape (403),
	//    machine mismatch (403), cross-site (403), non-download navigation (403),
	//    internal actions blocked on /rpc (400), and logout revokes active tickets (401).
	for _, tc := range []struct {
		file     string
		wantCode int
	}{
		{"fake.mp4", http.StatusUnsupportedMediaType},
		{".env", http.StatusForbidden},
		{"escape.mp4", http.StatusForbidden},
	} {
		tok := issueTestMediaTicket(t, env.srv.URL, cookies, machineID, projDir, tc.file)
		req, _ := http.NewRequest(http.MethodGet, env.srv.URL+"/api/machines/"+machineID+"/files/stream?ticket="+url.QueryEscape(tok), nil)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Dest", "video")
		resp, err := httpClient.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", tc.file, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != tc.wantCode {
			t.Fatalf("%s: got %d, want %d", tc.file, resp.StatusCode, tc.wantCode)
		}
	}

	// Wrong machine ID with valid ticket -> 403.
	wrongMachineReq, _ := http.NewRequest(http.MethodGet, env.srv.URL+"/api/machines/m_other/files/stream?ticket="+url.QueryEscape(mp4Ticket), nil)
	wrongMachineReq.Header.Set("Sec-Fetch-Site", "same-origin")
	wrongMachineReq.Header.Set("Sec-Fetch-Dest", "video")
	wrongMachineResp, err := httpClient.Do(wrongMachineReq)
	if err != nil {
		t.Fatalf("wrong machine: %v", err)
	}
	_ = wrongMachineResp.Body.Close()
	if wrongMachineResp.StatusCode != http.StatusForbidden {
		t.Fatalf("wrong machine status=%d, want 403", wrongMachineResp.StatusCode)
	}

	// Cross-site blocked -> 403.
	crossSiteReq, _ := http.NewRequest(http.MethodGet, streamURL, nil)
	crossSiteReq.Header.Set("Sec-Fetch-Site", "cross-site")
	crossSiteReq.Header.Set("Sec-Fetch-Dest", "video")
	crossSiteResp, err := httpClient.Do(crossSiteReq)
	if err != nil {
		t.Fatalf("cross-site: %v", err)
	}
	_ = crossSiteResp.Body.Close()
	if crossSiteResp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-site status=%d, want 403", crossSiteResp.StatusCode)
	}

	// Navigation without download=1 blocked -> 403.
	navReq, _ := http.NewRequest(http.MethodGet, streamURL, nil)
	navReq.Header.Set("Sec-Fetch-Site", "same-origin")
	navReq.Header.Set("Sec-Fetch-Mode", "navigate")
	navReq.Header.Set("Sec-Fetch-Dest", "document")
	navResp, err := httpClient.Do(navReq)
	if err != nil {
		t.Fatalf("nav: %v", err)
	}
	_ = navResp.Body.Close()
	if navResp.StatusCode != http.StatusForbidden {
		t.Fatalf("nav without download=1 status=%d, want 403", navResp.StatusCode)
	}

	// Internal stream actions MUST NOT be callable via POST /api/machines/{id}/rpc.
	for _, action := range []string{
		protocol.ActionFileStreamRange,
		protocol.ActionFileStreamAck,
		protocol.ActionFileStreamCancel,
	} {
		rpcBody, _ := json.Marshal(map[string]any{"action": action, "payload": map[string]any{}})
		rpcReq, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/machines/"+machineID+"/rpc", bytes.NewReader(rpcBody))
		rpcReq.Header.Set("Content-Type", "application/json")
		rpcReq.Header.Set("Origin", env.srv.URL)
		rpcReq.Header.Set("Sec-Fetch-Site", "same-origin")
		for _, c := range cookies {
			rpcReq.AddCookie(c)
		}
		rpcResp, err := httpClient.Do(rpcReq)
		if err != nil {
			t.Fatalf("rpc %s: %v", action, err)
		}
		_ = rpcResp.Body.Close()
		if rpcResp.StatusCode != http.StatusBadRequest {
			t.Fatalf("rpc %s status=%d, want 400", action, rpcResp.StatusCode)
		}
	}

	// Logout immediately revokes all media tickets for that device (401).
	logoutReq, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/auth/logout", nil)
	logoutReq.Header.Set("Origin", env.srv.URL)
	logoutReq.Header.Set("Sec-Fetch-Site", "same-origin")
	for _, c := range cookies {
		logoutReq.AddCookie(c)
	}
	logoutResp, err := httpClient.Do(logoutReq)
	if err != nil {
		t.Fatalf("logout: %v", err)
	}
	_ = logoutResp.Body.Close()
	if logoutResp.StatusCode != http.StatusOK {
		t.Fatalf("logout status=%d, want 200", logoutResp.StatusCode)
	}

	afterLogoutReq, _ := http.NewRequest(http.MethodGet, streamURL, nil)
	afterLogoutReq.Header.Set("Sec-Fetch-Site", "same-origin")
	afterLogoutReq.Header.Set("Sec-Fetch-Dest", "video")
	afterLogoutResp, err := httpClient.Do(afterLogoutReq)
	if err != nil {
		t.Fatalf("after logout: %v", err)
	}
	_ = afterLogoutResp.Body.Close()
	if afterLogoutResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("ticket after logout status=%d, want 401", afterLogoutResp.StatusCode)
	}
}

// TestMediaStreamIncrementalFlushAndCancelPropagation proves:
// 1. Hub flushes chunk 0 immediately to the HTTP client before chunk 1 arrives (zero full-file buffering).
// 2. When the HTTP client disconnects mid-stream, Hub sends ActionFileStreamCancel to Agent.
func TestMediaStreamIncrementalFlushAndCancelPropagation(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)

	agentCtx, agentCancel := context.WithCancel(context.Background())
	t.Cleanup(agentCancel)

	machineID, _, mPriv := env.enrollMachine(t, cookies, "mock-stream-agent")
	wsConn, err := dialAndAuthAgent(t, agentCtx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	t.Cleanup(func() { _ = wsConn.CloseNow() })

	chunk0 := bytes.Repeat([]byte("A"), protocol.MediaStreamChunkSize)
	cancelReceived := make(chan string, 1)
	go func() {
		for {
			_, raw, err := wsConn.Read(agentCtx)
			if err != nil {
				return
			}
			var f protocol.WireFrame
			if json.Unmarshal(raw, &f) != nil {
				continue
			}
			switch f.Action {
			case protocol.ActionFileStreamRange:
				// Send ONLY chunk 0 (of 2 chunks) and intentionally hold chunk 1 forever.
				hdr := protocol.MediaStreamFrameHeader{
					ID:         f.ID,
					Path:       "slow.mp4",
					MIMEType:   "video/mp4",
					TotalSize:  int64(protocol.MediaStreamChunkSize * 2),
					RangeStart: 0,
					RangeEnd:   int64(protocol.MediaStreamChunkSize*2 - 1),
					StatusCode: http.StatusOK,
					ChunkIndex: 0,
					Final:      false,
				}
				bin, _ := protocol.EncodeMediaStreamFrame(hdr, chunk0)
				_ = wsConn.Write(agentCtx, websocket.MessageBinary, bin)
			case protocol.ActionFileStreamCancel:
				var cp protocol.FileStreamCancelRequest
				if json.Unmarshal(f.Payload, &cp) == nil && cp.StreamID != "" {
					select {
					case cancelReceived <- cp.StreamID:
					default:
					}
				}
			}
		}
	}()

	ticket := issueTestMediaTicket(t, env.srv.URL, cookies, machineID, "/proj", "slow.mp4")
	reqCtx, reqCancel := context.WithCancel(context.Background())
	defer reqCancel()

	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, env.srv.URL+"/api/machines/"+machineID+"/files/stream?ticket="+url.QueryEscape(ticket), nil)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("Sec-Fetch-Dest", "video")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}

	// Prove chunk 0 is flushed immediately to client even though chunk 1 is NEVER sent!
	gotChunk0 := make([]byte, len(chunk0))
	readDone := make(chan error, 1)
	go func() {
		_, err := io.ReadFull(resp.Body, gotChunk0)
		readDone <- err
	}()
	select {
	case err := <-readDone:
		if err != nil {
			t.Fatalf("read chunk 0: %v", err)
		}
		if !bytes.Equal(gotChunk0, chunk0) {
			t.Fatalf("chunk 0 bytes mismatch")
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("chunk 0 was not flushed incrementally before chunk 1 arrived")
	}

	// Disconnect client mid-stream -> Hub MUST notify mock agent with ActionFileStreamCancel.
	reqCancel()
	_ = resp.Body.Close()

	select {
	case cancelledID := <-cancelReceived:
		if cancelledID == "" {
			t.Fatalf("expected non-empty cancelled stream_id")
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for ActionFileStreamCancel on agent after client disconnect")
	}
}

// TestMediaStreamDeviceRevocationAbortsInFlightStream proves [MEDIUM-2]:
// revoking/disconnecting the owning device immediately terminates an in-flight
// HTTP video stream and propagates ActionFileStreamCancel to the Agent.
func TestMediaStreamDeviceRevocationAbortsInFlightStream(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)

	agentCtx, agentCancel := context.WithCancel(context.Background())
	t.Cleanup(agentCancel)

	machineID, _, mPriv := env.enrollMachine(t, cookies, "mock-revoke-stream")
	wsConn, err := dialAndAuthAgent(t, agentCtx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	t.Cleanup(func() { _ = wsConn.CloseNow() })

	chunk0 := bytes.Repeat([]byte("R"), protocol.MediaStreamChunkSize)
	cancelReceived := make(chan string, 1)
	go func() {
		for {
			_, raw, err := wsConn.Read(agentCtx)
			if err != nil {
				return
			}
			var f protocol.WireFrame
			if json.Unmarshal(raw, &f) != nil {
				continue
			}
			switch f.Action {
			case protocol.ActionFileStreamRange:
				hdr := protocol.MediaStreamFrameHeader{
					ID:         f.ID,
					Path:       "live.mp4",
					MIMEType:   "video/mp4",
					TotalSize:  int64(protocol.MediaStreamChunkSize * 4),
					RangeStart: 0,
					RangeEnd:   int64(protocol.MediaStreamChunkSize*4 - 1),
					StatusCode: http.StatusOK,
					ChunkIndex: 0,
					Final:      false,
				}
				bin, _ := protocol.EncodeMediaStreamFrame(hdr, chunk0)
				_ = wsConn.Write(agentCtx, websocket.MessageBinary, bin)
			case protocol.ActionFileStreamCancel:
				var cp protocol.FileStreamCancelRequest
				if json.Unmarshal(f.Payload, &cp) == nil && cp.StreamID != "" {
					select {
					case cancelReceived <- cp.StreamID:
					default:
					}
				}
			}
		}
	}()

	ticket := issueTestMediaTicket(t, env.srv.URL, cookies, machineID, "/proj", "live.mp4")
	req, _ := http.NewRequest(http.MethodGet, env.srv.URL+"/api/machines/"+machineID+"/files/stream?ticket="+url.QueryEscape(ticket), nil)
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.Header.Set("Sec-Fetch-Dest", "video")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	defer resp.Body.Close()

	// Read chunk 0 to confirm stream is actively in flight.
	gotChunk0 := make([]byte, len(chunk0))
	if _, err := io.ReadFull(resp.Body, gotChunk0); err != nil {
		t.Fatalf("read chunk 0: %v", err)
	}

	// Trigger device logout (which calls rt.DisconnectDevice(deviceID)) while stream is in flight.
	logoutReq, _ := http.NewRequest(http.MethodPost, env.srv.URL+"/api/auth/logout", nil)
	for _, c := range cookies {
		logoutReq.AddCookie(c)
	}
	logoutResp, err := http.DefaultClient.Do(logoutReq)
	if err != nil {
		t.Fatalf("logout: %v", err)
	}
	_ = logoutResp.Body.Close()
	if logoutResp.StatusCode != http.StatusOK {
		t.Fatalf("logout status=%d, want 200", logoutResp.StatusCode)
	}

	// 1. Agent MUST receive ActionFileStreamCancel immediately.
	select {
	case cancelledID := <-cancelReceived:
		if cancelledID == "" {
			t.Fatalf("expected non-empty cancelled stream_id")
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("in-flight stream was NOT cancelled on device logout/revocation")
	}

	// 2. Client reading the remaining body MUST terminate immediately with unexpected EOF/error.
	readRestDone := make(chan error, 1)
	go func() {
		_, rerr := io.ReadAll(resp.Body)
		readRestDone <- rerr
	}()
	select {
	case rerr := <-readRestDone:
		if rerr == nil {
			t.Fatalf("expected truncated/aborted stream read error after revocation")
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("in-flight HTTP stream body did not terminate after device revocation")
	}
}

// TestMediaStreamHubPerMachineConcurrencyCap proves [HIGH-1]:
// Hub enforces maxConcurrentMediaStreamsPerMachine (6) independently per machine,
// returning 429 Too Many Requests for excess concurrent streams and releasing slots cleanly.
func TestMediaStreamHubPerMachineConcurrencyCap(t *testing.T) {
	env := newTestHubEnv(t)
	cookies := env.loginOwner(t)

	agentCtx, agentCancel := context.WithCancel(context.Background())
	t.Cleanup(agentCancel)

	machineID, _, mPriv := env.enrollMachine(t, cookies, "mock-cap-stream")
	wsConn, err := dialAndAuthAgent(t, agentCtx, env.srv.URL, machineID, mPriv)
	if err != nil {
		t.Fatalf("dialAndAuthAgent: %v", err)
	}
	t.Cleanup(func() { _ = wsConn.CloseNow() })

	chunk0 := bytes.Repeat([]byte("C"), 1024)
	go func() {
		for {
			_, raw, err := wsConn.Read(agentCtx)
			if err != nil {
				return
			}
			var f protocol.WireFrame
			if json.Unmarshal(raw, &f) != nil {
				continue
			}
			if f.Action == protocol.ActionFileStreamRange {
				hdr := protocol.MediaStreamFrameHeader{
					ID:         f.ID,
					Path:       "hold.mp4",
					MIMEType:   "video/mp4",
					TotalSize:  4096,
					RangeStart: 0,
					RangeEnd:   4095,
					StatusCode: http.StatusOK,
					ChunkIndex: 0,
					Final:      false,
				}
				bin, _ := protocol.EncodeMediaStreamFrame(hdr, chunk0)
				_ = wsConn.Write(agentCtx, websocket.MessageBinary, bin)
			}
		}
	}()

	ticket := issueTestMediaTicket(t, env.srv.URL, cookies, machineID, "/proj", "hold.mp4")
	streamURL := env.srv.URL + "/api/machines/" + machineID + "/files/stream?ticket=" + url.QueryEscape(ticket)

	var cancels []context.CancelFunc
	var resps []*http.Response
	t.Cleanup(func() {
		for _, c := range cancels {
			c()
		}
		for _, r := range resps {
			_ = r.Body.Close()
		}
	})

	// Hold 6 concurrent streams open (each reads chunk 0 and pauses waiting for chunk 1).
	for i := 0; i < maxConcurrentMediaStreamsPerMachine; i++ {
		rctx, rcancel := context.WithCancel(context.Background())
		cancels = append(cancels, rcancel)
		req, _ := http.NewRequestWithContext(rctx, http.MethodGet, streamURL, nil)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Dest", "video")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("stream %d: %v", i, err)
		}
		resps = append(resps, resp)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("stream %d status=%d, want 200", i, resp.StatusCode)
		}
		buf := make([]byte, len(chunk0))
		if _, err := io.ReadFull(resp.Body, buf); err != nil {
			t.Fatalf("stream %d read chunk 0: %v", i, err)
		}
	}

	// 7th concurrent stream MUST be rejected immediately with 429 Too Many Requests.
	overReq, _ := http.NewRequest(http.MethodGet, streamURL, nil)
	overReq.Header.Set("Sec-Fetch-Site", "same-origin")
	overReq.Header.Set("Sec-Fetch-Dest", "video")
	overResp, err := http.DefaultClient.Do(overReq)
	if err != nil {
		t.Fatalf("7th stream: %v", err)
	}
	_ = overResp.Body.Close()
	if overResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("7th stream status=%d, want 429", overResp.StatusCode)
	}
}

func TestBuildAttachmentContentDispositionSanitizesBiDiAndRFC5987(t *testing.T) {
	got := buildAttachmentContentDisposition("dir/clip\u202e_a'b*c\u2066.mp4", "video/mp4")
	if strings.ContainsAny(got, "\u202e\u2066") {
		t.Fatalf("BiDi control characters were not stripped: %q", got)
	}
	if !strings.Contains(got, `filename="clip_a'b*c.mp4"`) {
		t.Fatalf("unexpected ascii filename in %q", got)
	}
	if !strings.Contains(got, "filename*=UTF-8''clip_a%27b%2Ac.mp4") {
		t.Fatalf("RFC 5987 must percent-encode ' and *: got %q", got)
	}
}
