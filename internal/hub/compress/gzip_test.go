package compress

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/66Ronghua99/Hydra/internal/hub/webui"
	"github.com/coder/websocket"
)

func gunzipBytes(t *testing.T, compressed []byte) []byte {
	t.Helper()
	gr, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		t.Fatalf("gzip.NewReader: %v", err)
	}
	defer gr.Close()
	out, err := io.ReadAll(gr)
	if err != nil {
		t.Fatalf("gzip read: %v", err)
	}
	return out
}

func TestCompressionLevelAndMinBytesBounds(t *testing.T) {
	if MinCompressBytes != 1024 {
		t.Fatalf("MinCompressBytes = %d, want 1024", MinCompressBytes)
	}
	if CompressionLevel < gzip.BestSpeed || CompressionLevel > 5 {
		t.Fatalf("CompressionLevel = %d, must be within [%d, 5]", CompressionLevel, gzip.BestSpeed)
	}
}

func TestExcludedPathsAndBREACHBypass(t *testing.T) {
	largeJSON := `{"secret":"` + strings.Repeat("token-credential-payload-", 200) + `"}`
	if len(largeJSON) < 4096 {
		t.Fatalf("expected large payload, got %d", len(largeJSON))
	}

	var wrappedFlags []bool
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, isWrapped := w.(*gzipResponseWriter)
		wrappedFlags = append(wrappedFlags, isWrapped)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, largeJSON)
	})
	handler := Wrap(inner)

	excludedCases := []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/auth/login"},
		{http.MethodPost, "/api/auth/refresh"},
		{http.MethodPost, "/api/auth/logout"},
		{http.MethodGet, "/api/auth/me"},
		{http.MethodGet, "/api/auth/devices"},
		{http.MethodGet, "//api/auth/me"},
		{http.MethodGet, "/api/auth/../auth/me"},
		{http.MethodPost, "/api/machines/pairing-token"},
		{http.MethodPost, "/api/machines/enroll"},
		{http.MethodGet, "/api/machines/m_123/files/raw"},
		{http.MethodGet, "/api/machines/m_123/files/raw/"},
		{http.MethodGet, "/api/machines/m_123/files/stream"},
		{http.MethodGet, "/api/machines/m_123/files/stream/"},
		{http.MethodGet, "/ws/client"},
		{http.MethodGet, "/ws/agent"},
		{http.MethodGet, "/healthz"},
	}

	for i, tc := range excludedCases {
		req := httptest.NewRequest(tc.method, tc.path, nil)
		req.Header.Set("Accept-Encoding", "gzip")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s: status=%d, want 200", tc.method, tc.path, rec.Code)
		}
		if wrappedFlags[i] {
			t.Fatalf("%s %s: excluded path must pass through original ResponseWriter unwrapped", tc.method, tc.path)
		}
		if ce := rec.Header().Get("Content-Encoding"); ce != "" {
			t.Fatalf("%s %s: unexpected Content-Encoding=%q", tc.method, tc.path, ce)
		}
		if rec.Body.String() != largeJSON {
			t.Fatalf("%s %s: body mismatch (len=%d vs %d)", tc.method, tc.path, rec.Body.Len(), len(largeJSON))
		}
	}
}

func TestAcceptEncodingRFC9110Parsing(t *testing.T) {
	cases := []struct {
		header string
		want   bool
	}{
		{"", false},
		{"gzip", true},
		{"GZIP", true},
		{"br, gzip, deflate", true},
		{"deflate, gzip;q=0.5", true},
		{"gzip;q=1", true},
		{"gzip;q=1.000", true},
		{"gzip;q=0.001", true},
		{"*", true},
		{"br, *;q=0.2", true},
		{"gzip;q=0", false},
		{"gzip; q=0", false},
		{"gzip;q=0.0", false},
		{"gzip;q=0.000", false},
		{"gzip;q=0, *;q=1", false},
		{"*;q=1, gzip;q=0", false},
		{"*;q=0", false},
		{"deflate, br", false},
		{"mygzip", false},
		{"gzip2", false},
		{"gzip;foo=bar;q=0", false},
		{"gzip;q=invalid", false},
		{"gzip;q=1.5", false},
		{"gzip;q=-0.1", false},
		{"gzip;q=0.0001", false},
		{"gzip;q=1.001", false},
		{"gzip;q=0.5, gzip;q=0", false},
	}

	payload := strings.Repeat(`{"key":"value","text":"compressible-json-data"}`, 60)
	handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, payload)
	}))

	for _, tc := range cases {
		t.Run(fmt.Sprintf("ae=%q", tc.header), func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/api/machines", nil)
			if tc.header != "" {
				req.Header.Set("Accept-Encoding", tc.header)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			gotCompressed := rec.Header().Get("Content-Encoding") == "gzip"
			if gotCompressed != tc.want {
				t.Fatalf("Accept-Encoding=%q: got compressed=%v, want %v (CE=%q)", tc.header, gotCompressed, tc.want, rec.Header().Get("Content-Encoding"))
			}
			if !hasVaryToken(rec.Header(), "Accept-Encoding") {
				t.Fatalf("Accept-Encoding=%q: expected Vary: Accept-Encoding, got %v", tc.header, rec.Header().Values("Vary"))
			}
			if gotCompressed {
				plain := gunzipBytes(t, rec.Body.Bytes())
				if string(plain) != payload {
					t.Fatalf("Accept-Encoding=%q: decompressed body mismatch", tc.header)
				}
			} else if rec.Body.String() != payload {
				t.Fatalf("Accept-Encoding=%q: plaintext body mismatch", tc.header)
			}
		})
	}
}

func TestNDJSONStreamingFirstFlushAndRealTimeDelivery(t *testing.T) {
	lineAObj := map[string]any{
		"machine_id": "m_fast",
		"data":       map[string]any{"sessions": []string{strings.Repeat("alpha-session-", 50)}},
	}
	lineBObj := map[string]any{
		"machine_id": "m_slow",
		"data":       map[string]any{"sessions": []string{strings.Repeat("beta-session-", 50)}},
	}
	lineA, _ := json.Marshal(lineAObj)
	lineB, _ := json.Marshal(lineBObj)
	if len(lineA) >= MinCompressBytes || len(lineB) >= MinCompressBytes {
		t.Fatalf("expected each NDJSON line < %d B to prove streaming bypasses threshold (got %d, %d)", MinCompressBytes, len(lineA), len(lineB))
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/machines/sessions/stream", func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		// Exact sequence used by internal/hub/relay/router.go:handleStreamSessions:
		// Content-Type -> Cache-Control -> WriteHeader(200) -> initial Flush() before any body bytes.
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		flusher.Flush()

		time.Sleep(10 * time.Millisecond)
		_, _ = w.Write(append(append([]byte(nil), lineA...), '\n'))
		flusher.Flush()

		time.Sleep(390 * time.Millisecond)
		_, _ = w.Write(append(append([]byte(nil), lineB...), '\n'))
		flusher.Flush()
	})
	mux.HandleFunc("GET /api/machines/sessions/stream-empty", func(w http.ResponseWriter, r *http.Request) {
		flusher := w.(http.Flusher)
		w.Header().Set("Content-Type", "application/x-ndjson")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		flusher.Flush()
	})

	srv := httptest.NewServer(Wrap(mux))
	defer srv.Close()

	client := &http.Client{
		Transport: &http.Transport{DisableCompression: true},
	}

	// 1. Two-machine real-time streaming test (< 100ms for machine A while machine B sleeps 400ms).
	start := time.Now()
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/machines/sessions/stream", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("stream request: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d, want 200", resp.StatusCode)
	}
	if ce := resp.Header.Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("Content-Encoding=%q, want gzip", ce)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control=%q, want no-store", cc)
	}
	if !hasVaryToken(resp.Header, "Accept-Encoding") {
		t.Fatalf("missing Vary: Accept-Encoding: %v", resp.Header.Values("Vary"))
	}
	if cl := resp.Header.Get("Content-Length"); cl != "" {
		t.Fatalf("unexpected Content-Length=%q on gzipped stream", cl)
	}

	gr, err := gzip.NewReader(resp.Body)
	if err != nil {
		t.Fatalf("gzip.NewReader on stream: %v", err)
	}
	defer gr.Close()

	sc := bufio.NewScanner(gr)
	if !sc.Scan() {
		t.Fatalf("expected first NDJSON line, err=%v", sc.Err())
	}
	firstLineElapsed := time.Since(start)
	if firstLineElapsed >= 250*time.Millisecond {
		t.Fatalf("first NDJSON line arrived too late (%v); response was buffered instead of streamed", firstLineElapsed)
	}
	if got := sc.Bytes(); !bytes.Equal(got, lineA) {
		t.Fatalf("line 1 mismatch:\n got: %s\nwant: %s", string(got), string(lineA))
	}

	if !sc.Scan() {
		t.Fatalf("expected second NDJSON line, err=%v", sc.Err())
	}
	if got := sc.Bytes(); !bytes.Equal(got, lineB) {
		t.Fatalf("line 2 mismatch:\n got: %s\nwant: %s", string(got), string(lineB))
	}
	if sc.Scan() {
		t.Fatalf("unexpected extra line: %s", sc.Text())
	}
	if err := sc.Err(); err != nil {
		t.Fatalf("scanner error: %v", err)
	}

	// 2. Empty NDJSON stream (0 online machines) must still produce a valid gzip stream.
	emptyReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/machines/sessions/stream-empty", nil)
	emptyReq.Header.Set("Accept-Encoding", "gzip")
	emptyResp, err := client.Do(emptyReq)
	if err != nil {
		t.Fatalf("empty stream request: %v", err)
	}
	defer emptyResp.Body.Close()
	if emptyResp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("empty NDJSON Content-Encoding=%q, want gzip", emptyResp.Header.Get("Content-Encoding"))
	}
	emptyGR, err := gzip.NewReader(emptyResp.Body)
	if err != nil {
		t.Fatalf("empty NDJSON gzip.NewReader: %v", err)
	}
	emptyBody, err := io.ReadAll(emptyGR)
	_ = emptyGR.Close()
	if err != nil || len(emptyBody) != 0 {
		t.Fatalf("empty NDJSON decompress: len=%d err=%v", len(emptyBody), err)
	}
}

func TestNonNDJSONFlushBelowThresholdAbandonsCompression(t *testing.T) {
	handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "early-small-chunk")
		w.(http.Flusher).Flush()
		_, _ = io.WriteString(w, strings.Repeat("-more-data", 200))
	}))

	req := httptest.NewRequest(http.MethodGet, "/api/custom", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if ce := rec.Header().Get("Content-Encoding"); ce != "" {
		t.Fatalf("expected plaintext after early Flush < 1024B, got Content-Encoding=%q", ce)
	}
	if !hasVaryToken(rec.Header(), "Accept-Encoding") {
		t.Fatalf("expected Vary: Accept-Encoding on compressible MIME")
	}
	want := "early-small-chunk" + strings.Repeat("-more-data", 200)
	if rec.Body.String() != want {
		t.Fatalf("body mismatch: got len=%d want len=%d", rec.Body.Len(), len(want))
	}
}

func TestWebSocketHijackAndInterfacePassthrough(t *testing.T) {
	// 1. Verify wrapped writer exposes Unwrap, Flusher, and Hijacker (including ResponseController).
	var sawInterfaces bool
	wrapCheck := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gw, ok := w.(*gzipResponseWriter)
		if !ok {
			t.Errorf("expected *gzipResponseWriter on normal route")
			return
		}
		if gw.Unwrap() == nil {
			t.Errorf("Unwrap() returned nil")
		}
		if _, ok := w.(http.Flusher); !ok {
			t.Errorf("wrapped writer missing http.Flusher")
		}
		if _, ok := w.(http.Hijacker); !ok {
			t.Errorf("wrapped writer missing http.Hijacker")
		}
		if err := http.NewResponseController(w).Flush(); err != nil {
			t.Errorf("ResponseController.Flush failed: %v", err)
		}
		sawInterfaces = true
	}))
	req := httptest.NewRequest(http.MethodGet, "/api/machines", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	wrapCheck.ServeHTTP(httptest.NewRecorder(), req)
	if !sawInterfaces {
		t.Fatalf("interface check handler did not complete")
	}

	// 2. Real WebSocket upgrade on both /ws/client and a non-/ws path with Upgrade header.
	var sawUnwrappedOnUpgrade bool
	mux := http.NewServeMux()
	wsHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, isWrapped := w.(*gzipResponseWriter); isWrapped {
			t.Errorf("WebSocket upgrade route %s must receive unwrapped ResponseWriter", r.URL.Path)
			return
		}
		sawUnwrappedOnUpgrade = true
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		typ, msg, err := c.Read(r.Context())
		if err != nil {
			return
		}
		_ = c.Write(r.Context(), typ, msg)
	})
	mux.Handle("/ws/client", wsHandler)
	mux.Handle("/custom-upgrade", wsHandler)

	srv := httptest.NewServer(Wrap(mux))
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, p := range []string{"/ws/client", "/custom-upgrade"} {
		sawUnwrappedOnUpgrade = false
		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + p
		c, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
			HTTPHeader: http.Header{"Accept-Encoding": []string{"gzip"}},
		})
		if err != nil {
			t.Fatalf("websocket.Dial %s: %v", p, err)
		}
		if err := c.Write(ctx, websocket.MessageText, []byte("ping-ws")); err != nil {
			t.Fatalf("ws write %s: %v", p, err)
		}
		_, got, err := c.Read(ctx)
		_ = c.Close(websocket.StatusNormalClosure, "")
		if err != nil || string(got) != "ping-ws" {
			t.Fatalf("ws echo %s: got=%q err=%v", p, string(got), err)
		}
		if !sawUnwrappedOnUpgrade {
			t.Fatalf("expected unwrapped writer for %s", p)
		}
	}
}

func TestHeadNoBodyStatusesAndRangeSkipped(t *testing.T) {
	largeBody := strings.Repeat("compressible-text-line\n", 120)
	mux := http.NewServeMux()
	mux.HandleFunc("/head-target", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(largeBody)))
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = io.WriteString(w, largeBody)
		}
	})
	mux.HandleFunc("/status-204", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/status-304", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", `"static-v1"`)
		w.WriteHeader(http.StatusNotModified)
	})
	mux.HandleFunc("/status-103", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Link", "</app.js>; rel=preload; as=script")
		w.WriteHeader(http.StatusEarlyHints)
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "<html>"+strings.Repeat("<p>hello</p>", 120)+"</html>")
	})
	mux.HandleFunc("/range-target", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Range", "bytes 0-127/4096")
		w.WriteHeader(http.StatusPartialContent)
		_, _ = io.WriteString(w, strings.Repeat("r", 128))
	})

	handler := Wrap(mux)

	// HEAD
	headReq := httptest.NewRequest(http.MethodHead, "/head-target", nil)
	headReq.Header.Set("Accept-Encoding", "gzip")
	headRec := httptest.NewRecorder()
	handler.ServeHTTP(headRec, headReq)
	if headRec.Code != http.StatusOK || headRec.Header().Get("Content-Encoding") != "" || headRec.Body.Len() != 0 {
		t.Fatalf("HEAD failed: code=%d CE=%q bodyLen=%d", headRec.Code, headRec.Header().Get("Content-Encoding"), headRec.Body.Len())
	}

	// 204
	req204 := httptest.NewRequest(http.MethodGet, "/status-204", nil)
	req204.Header.Set("Accept-Encoding", "gzip")
	rec204 := httptest.NewRecorder()
	handler.ServeHTTP(rec204, req204)
	if rec204.Code != http.StatusNoContent || rec204.Header().Get("Content-Encoding") != "" || rec204.Body.Len() != 0 {
		t.Fatalf("204 failed: code=%d CE=%q bodyLen=%d", rec204.Code, rec204.Header().Get("Content-Encoding"), rec204.Body.Len())
	}

	// 304
	req304 := httptest.NewRequest(http.MethodGet, "/status-304", nil)
	req304.Header.Set("Accept-Encoding", "gzip")
	rec304 := httptest.NewRecorder()
	handler.ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified || rec304.Header().Get("Content-Encoding") != "" || rec304.Body.Len() != 0 {
		t.Fatalf("304 failed: code=%d CE=%q bodyLen=%d", rec304.Code, rec304.Header().Get("Content-Encoding"), rec304.Body.Len())
	}

	// 103 Early Hints followed by 200 OK over real HTTP server
	srv := httptest.NewServer(handler)
	defer srv.Close()
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	req103, _ := http.NewRequest(http.MethodGet, srv.URL+"/status-103", nil)
	req103.Header.Set("Accept-Encoding", "gzip")
	resp103, err := client.Do(req103)
	if err != nil {
		t.Fatalf("103+200 request: %v", err)
	}
	raw103, _ := io.ReadAll(resp103.Body)
	_ = resp103.Body.Close()
	if resp103.StatusCode != http.StatusOK || resp103.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("103+200 failed: status=%d CE=%q", resp103.StatusCode, resp103.Header.Get("Content-Encoding"))
	}
	if !strings.HasPrefix(string(gunzipBytes(t, raw103)), "<html>") {
		t.Fatalf("103+200 gunzip mismatch")
	}

	// Range request
	rangeReq := httptest.NewRequest(http.MethodGet, "/range-target", nil)
	rangeReq.Header.Set("Accept-Encoding", "gzip")
	rangeReq.Header.Set("Range", "bytes=0-127")
	rangeRec := httptest.NewRecorder()
	handler.ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent || rangeRec.Header().Get("Content-Encoding") != "" || rangeRec.Body.Len() != 128 {
		t.Fatalf("Range failed: code=%d CE=%q bodyLen=%d", rangeRec.Code, rangeRec.Header().Get("Content-Encoding"), rangeRec.Body.Len())
	}
}

func TestMinCompressThresholdAndExistingContentEncoding(t *testing.T) {
	// 1. 1023 B stays plaintext with Content-Length preserved and Vary added.
	small := strings.Repeat("a", MinCompressBytes-1)
	smallHandler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(small)))
		w.Header().Set("ETag", `"small-etag"`)
		_, _ = io.WriteString(w, small)
	}))
	smallReq := httptest.NewRequest(http.MethodGet, "/api/machines", nil)
	smallReq.Header.Set("Accept-Encoding", "gzip")
	smallRec := httptest.NewRecorder()
	smallHandler.ServeHTTP(smallRec, smallReq)
	if ce := smallRec.Header().Get("Content-Encoding"); ce != "" {
		t.Fatalf("1023 B must not be compressed, got CE=%q", ce)
	}
	if cl := smallRec.Header().Get("Content-Length"); cl != strconv.Itoa(len(small)) {
		t.Fatalf("1023 B Content-Length=%q, want %d", cl, len(small))
	}
	if etag := smallRec.Header().Get("ETag"); etag != `"small-etag"` {
		t.Fatalf("uncompressed ETag should stay strong, got %q", etag)
	}
	if !hasVaryToken(smallRec.Header(), "Accept-Encoding") {
		t.Fatalf("1023 B compressible response must include Vary: Accept-Encoding")
	}
	if smallRec.Body.String() != small {
		t.Fatalf("1023 B body mismatch")
	}

	// 2. Exactly 1024 B (written across two chunks) compresses and deletes Content-Length.
	exact := strings.Repeat("b", MinCompressBytes)
	exactHandler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Length", strconv.Itoa(len(exact)))
		_, _ = io.WriteString(w, exact[:500])
		_, _ = io.WriteString(w, exact[500:])
	}))
	exactReq := httptest.NewRequest(http.MethodGet, "/api/machines", nil)
	exactReq.Header.Set("Accept-Encoding", "gzip")
	exactRec := httptest.NewRecorder()
	exactHandler.ServeHTTP(exactRec, exactReq)
	if ce := exactRec.Header().Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("1024 B must be compressed, got CE=%q", ce)
	}
	if cl := exactRec.Header().Get("Content-Length"); cl != "" {
		t.Fatalf("compressed response must delete Content-Length, got %q", cl)
	}
	if got := string(gunzipBytes(t, exactRec.Body.Bytes())); got != exact {
		t.Fatalf("1024 B gunzip mismatch")
	}

	// 3. Pre-existing Content-Encoding must not be double-compressed.
	preEncoded := strings.Repeat("pre-encoded-bytes-", 120)
	preHandler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Content-Encoding", "br")
		_, _ = io.WriteString(w, preEncoded)
	}))
	preReq := httptest.NewRequest(http.MethodGet, "/api/machines", nil)
	preReq.Header.Set("Accept-Encoding", "gzip")
	preRec := httptest.NewRecorder()
	preHandler.ServeHTTP(preRec, preReq)
	if ce := preRec.Header().Get("Content-Encoding"); ce != "br" {
		t.Fatalf("pre-encoded Content-Encoding=%q, want br", ce)
	}
	if preRec.Body.String() != preEncoded {
		t.Fatalf("pre-encoded response was unexpectedly modified")
	}
}

func TestMIMEAllowlistAndBinarySkip(t *testing.T) {
	body := bytes.Repeat([]byte("0123456789abcdef"), 256) // 4096 B

	cases := []struct {
		ct   string
		want bool
	}{
		{"text/plain; charset=utf-8", true},
		{"text/html; charset=utf-8", true},
		{"text/css", true},
		{"text/javascript; charset=utf-8", true},
		{"application/json", true},
		{"application/json; charset=utf-8", true},
		{"application/x-ndjson", true},
		{"application/javascript", true},
		{"application/manifest+json; charset=utf-8", true},
		{"application/xml", true},
		{"image/svg+xml", true},
		{"image/png", false},
		{"image/jpeg", false},
		{"image/webp", false},
		{"image/gif", false},
		{"image/avif", false},
		{"application/pdf", false},
		{"application/octet-stream", false},
		{"font/woff2", false},
		{"font/woff", false},
		{"audio/mpeg", false},
		{"video/mp4", false},
	}

	for _, tc := range cases {
		t.Run(tc.ct, func(t *testing.T) {
			handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tc.ct)
				_, _ = w.Write(body)
			}))
			req := httptest.NewRequest(http.MethodGet, "/assets/file", nil)
			req.Header.Set("Accept-Encoding", "gzip")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			got := rec.Header().Get("Content-Encoding") == "gzip"
			if got != tc.want {
				t.Fatalf("Content-Type=%q: got compressed=%v, want %v", tc.ct, got, tc.want)
			}
			if tc.want {
				if !bytes.Equal(gunzipBytes(t, rec.Body.Bytes()), body) {
					t.Fatalf("Content-Type=%q: gunzip mismatch", tc.ct)
				}
			} else {
				if !bytes.Equal(rec.Body.Bytes(), body) {
					t.Fatalf("Content-Type=%q: binary body altered", tc.ct)
				}
			}
		})
	}
}

func TestETagDowngradeVaryDedupAndHeaderPreservation(t *testing.T) {
	payload := strings.Repeat(`console.log("hydra-asset-bundle");`, 120)

	// 1. Strong ETag downgraded to weak, existing Vary preserved & deduped, security/cache headers preserved.
	cases := []struct {
		name      string
		inETag    string
		wantETag  string
		inVary    []string
		wantVarys []string
	}{
		{
			name:      "strong etag + no vary",
			inETag:    `"abc123"`,
			wantETag:  `W/"abc123"`,
			inVary:    nil,
			wantVarys: []string{"Accept-Encoding"},
		},
		{
			name:      "weak etag unchanged + existing Origin vary",
			inETag:    `W/"abc123"`,
			wantETag:  `W/"abc123"`,
			inVary:    []string{"Origin"},
			wantVarys: []string{"Origin", "Accept-Encoding"},
		},
		{
			name:      "vary already contains Accept-Encoding (case-insensitive) deduped",
			inETag:    `"xyz"`,
			wantETag:  `W/"xyz"`,
			inVary:    []string{"Origin, accept-encoding"},
			wantVarys: []string{"Origin, accept-encoding"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
				w.Header().Set("Content-Security-Policy", webui.ContentSecurityPolicy)
				w.Header().Set("X-Content-Type-Options", "nosniff")
				w.Header().Set("X-Frame-Options", "DENY")
				w.Header().Set("Referrer-Policy", "no-referrer")
				w.Header().Set("ETag", tc.inETag)
				for _, v := range tc.inVary {
					w.Header().Add("Vary", v)
				}
				_, _ = io.WriteString(w, payload)
			}))

			req := httptest.NewRequest(http.MethodGet, "/assets/app.js", nil)
			req.Header.Set("Accept-Encoding", "gzip")
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			if rec.Header().Get("Content-Encoding") != "gzip" {
				t.Fatalf("expected gzip")
			}
			if got := rec.Header().Get("ETag"); got != tc.wantETag {
				t.Fatalf("ETag=%q, want %q", got, tc.wantETag)
			}
			if got := rec.Header().Values("Vary"); len(got) != len(tc.wantVarys) {
				t.Fatalf("Vary=%v, want %v", got, tc.wantVarys)
			} else {
				for i := range got {
					if got[i] != tc.wantVarys[i] {
						t.Fatalf("Vary[%d]=%q, want %q (all=%v)", i, got[i], tc.wantVarys[i], got)
					}
				}
			}
			if got := rec.Header().Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
				t.Fatalf("Cache-Control modified: %q", got)
			}
			if got := rec.Header().Get("Content-Security-Policy"); got != webui.ContentSecurityPolicy {
				t.Fatalf("CSP modified: %q", got)
			}
			if rec.Header().Get("X-Content-Type-Options") != "nosniff" || rec.Header().Get("X-Frame-Options") != "DENY" || rec.Header().Get("Referrer-Policy") != "no-referrer" {
				t.Fatalf("security headers lost: %+v", rec.Header())
			}
		})
	}
}

func TestRequestBodyNeverDecompressed(t *testing.T) {
	// Compress a payload client-side and send it with Content-Encoding: gzip.
	// Middleware MUST NOT auto-decompress r.Body (prevents gzip bomb bypassing http.MaxBytesReader).
	var gzBuf bytes.Buffer
	zw := gzip.NewWriter(&gzBuf)
	_, _ = zw.Write([]byte(`{"action":"list_sessions","payload":{}}`))
	_ = zw.Close()
	rawWireBody := gzBuf.Bytes()

	var handlerSaw []byte
	handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var err error
		handlerSaw, err = io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read request body: %v", err)
		}
		w.WriteHeader(http.StatusBadRequest)
	}))

	req := httptest.NewRequest(http.MethodPost, "/api/machines/m1/rpc", bytes.NewReader(rawWireBody))
	req.Header.Set("Content-Encoding", "gzip")
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if !bytes.Equal(handlerSaw, rawWireBody) {
		t.Fatalf("request body was altered/decompressed: got len=%d want len=%d", len(handlerSaw), len(rawWireBody))
	}
}

func TestPoolHygieneConcurrentZeroCrossRequestBleedAndPanicSafety(t *testing.T) {
	handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/panic" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, strings.Repeat("pre-panic-payload-", 100))
			panic("simulated handler panic")
		}
		id := r.URL.Query().Get("id")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, fmt.Sprintf(`{"id":%q,"pad":%q}`, id, strings.Repeat(id+"-", 200)))
	}))

	// 1. Trigger a panic mid-compression to verify pooled writer is reset and safely returned.
	func() {
		defer func() {
			if recover() == nil {
				t.Fatalf("expected panic to propagate")
			}
		}()
		req := httptest.NewRequest(http.MethodGet, "/panic", nil)
		req.Header.Set("Accept-Encoding", "gzip")
		handler.ServeHTTP(httptest.NewRecorder(), req)
	}()

	// 2. Concurrent hammer under -race: verify zero data bleed across pooled gzip.Writers.
	const workers = 24
	const iters = 40
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for g := 0; g < workers; g++ {
		wg.Add(1)
		go func(gid int) {
			defer wg.Done()
			for i := 0; i < iters; i++ {
				id := fmt.Sprintf("w%02d-i%02d", gid, i)
				want := fmt.Sprintf(`{"id":%q,"pad":%q}`, id, strings.Repeat(id+"-", 200))
				req := httptest.NewRequest(http.MethodGet, "/api/machines/m1/rpc?id="+id, nil)
				req.Header.Set("Accept-Encoding", "gzip")
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Header().Get("Content-Encoding") != "gzip" {
					errCh <- fmt.Errorf("%s: missing gzip header", id)
					return
				}
				gr, err := gzip.NewReader(bytes.NewReader(rec.Body.Bytes()))
				if err != nil {
					errCh <- fmt.Errorf("%s: gzip.NewReader: %w", id, err)
					return
				}
				plain, err := io.ReadAll(gr)
				_ = gr.Close()
				if err != nil {
					errCh <- fmt.Errorf("%s: read gunzip: %w", id, err)
					return
				}
				if string(plain) != want {
					errCh <- fmt.Errorf("%s: cross-request bleed or corruption (got len=%d want len=%d)", id, len(plain), len(want))
					return
				}
			}
		}(g)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

func TestRPC100KBPayloadCompressionRatioAndStaticAssets(t *testing.T) {
	// 1. Realistic ~100 KiB Markdown/JSON RPC response (>= 70% wire reduction).
	mdBlock := "## Summary\n\n- Verified `internal/hub/compress/gzip.go` middleware order inside `security.Wrap`.\n- Confirmed NDJSON streaming flush delivers machine A before machine B.\n\n```go\nfunc Wrap(next http.Handler) http.Handler { return next }\n```\n"
	msgs := make([]map[string]any, 420)
	for i := range msgs {
		msgs[i] = map[string]any{
			"seq":      i + 1,
			"role":     "assistant",
			"markdown": fmt.Sprintf("Turn %d: %s", i+1, mdBlock),
		}
	}
	rpcPayload, err := json.Marshal(map[string]any{
		"type":       "rpc_response",
		"machine_id": "m_prod",
		"action":     "read_messages",
		"payload":    map[string]any{"messages": msgs},
	})
	if err != nil {
		t.Fatalf("marshal rpcPayload: %v", err)
	}
	if len(rpcPayload) < 100*1024 {
		t.Fatalf("expected >= 100 KiB RPC payload, got %d", len(rpcPayload))
	}

	rpcHandler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(rpcPayload)
	}))

	req := httptest.NewRequest(http.MethodPost, "/api/machines/m_prod/rpc", strings.NewReader(`{"action":"read_messages","payload":{}}`))
	req.Header.Set("Accept-Encoding", "gzip")
	rec := httptest.NewRecorder()
	rpcHandler.ServeHTTP(rec, req)

	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip")
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control=%q, want no-store", rec.Header().Get("Cache-Control"))
	}
	if !hasVaryToken(rec.Header(), "Accept-Encoding") {
		t.Fatalf("missing Vary: Accept-Encoding")
	}
	if rec.Header().Get("Content-Length") != "" {
		t.Fatalf("stale Content-Length present: %q", rec.Header().Get("Content-Length"))
	}
	reduction := 1.0 - float64(rec.Body.Len())/float64(len(rpcPayload))
	if reduction < 0.70 {
		t.Fatalf("expected >= 70%% wire reduction on 100KB RPC JSON, got %.1f%% (%d -> %d B)", reduction*100, len(rpcPayload), rec.Body.Len())
	}
	if got := gunzipBytes(t, rec.Body.Bytes()); !bytes.Equal(got, rpcPayload) {
		t.Fatalf("decompressed 100KB RPC payload not byte-identical")
	}
	t.Logf("100KB RPC JSON gzip reduction: %d B -> %d B (%.1f%% saved)", len(rpcPayload), rec.Body.Len(), reduction*100)

	// 2. Deterministic static FileServer asset test (JS compressed + immutable preserved, PNG untouched).
	mockFS := fstest.MapFS{
		"assets/app-abc123.js": &fstest.MapFile{
			Data:    []byte(strings.Repeat("export function renderWorkroom(a, b) { return a + b; }\n", 80)),
			ModTime: time.Unix(1700000000, 0),
		},
		"assets/logo.png": &fstest.MapFile{
			Data:    append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{0x42}, 4096)...),
			ModTime: time.Unix(1700000000, 0),
		},
	}
	fsHandler := http.FileServer(http.FS(mockFS))
	staticHandler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		fsHandler.ServeHTTP(w, r)
	}))

	jsReq := httptest.NewRequest(http.MethodGet, "/assets/app-abc123.js", nil)
	jsReq.Header.Set("Accept-Encoding", "gzip")
	jsRec := httptest.NewRecorder()
	staticHandler.ServeHTTP(jsRec, jsReq)
	if jsRec.Code != http.StatusOK || jsRec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("JS asset expected 200+gzip, got code=%d CE=%q", jsRec.Code, jsRec.Header().Get("Content-Encoding"))
	}
	if jsRec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("JS asset Cache-Control=%q", jsRec.Header().Get("Cache-Control"))
	}
	if !bytes.Equal(gunzipBytes(t, jsRec.Body.Bytes()), mockFS["assets/app-abc123.js"].Data) {
		t.Fatalf("JS asset gunzip mismatch")
	}

	pngReq := httptest.NewRequest(http.MethodGet, "/assets/logo.png", nil)
	pngReq.Header.Set("Accept-Encoding", "gzip")
	pngRec := httptest.NewRecorder()
	staticHandler.ServeHTTP(pngRec, pngReq)
	if pngRec.Code != http.StatusOK || pngRec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("PNG asset must not be compressed, got code=%d CE=%q", pngRec.Code, pngRec.Header().Get("Content-Encoding"))
	}
	if !bytes.Equal(pngRec.Body.Bytes(), mockFS["assets/logo.png"].Data) {
		t.Fatalf("PNG asset body mismatch")
	}

	// 3. Real embedded webui assets test when built dist/assets/*.js exists locally.
	entries, err := os.ReadDir(filepath.Join("..", "webui", "dist", "assets"))
	if err == nil {
		webHandler := Wrap(webui.HandlerWithOptions(webui.Options{PublicURL: "https://hydra.tail1234.ts.net"}))
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".js") {
				continue
			}
			info, statErr := e.Info()
			if statErr != nil || info.Size() < MinCompressBytes {
				continue
			}
			wReq := httptest.NewRequest(http.MethodGet, "/assets/"+e.Name(), nil)
			wReq.Header.Set("Accept-Encoding", "gzip")
			wRec := httptest.NewRecorder()
			webHandler.ServeHTTP(wRec, wReq)
			if wRec.Code != http.StatusOK || wRec.Header().Get("Content-Encoding") != "gzip" {
				t.Fatalf("real webui asset %s expected 200+gzip, got %d CE=%q", e.Name(), wRec.Code, wRec.Header().Get("Content-Encoding"))
			}
			if cc := wRec.Header().Get("Cache-Control"); cc != "public, max-age=31536000, immutable" {
				t.Fatalf("real webui asset %s Cache-Control=%q", e.Name(), cc)
			}
			if !strings.Contains(wRec.Header().Get("Content-Security-Policy"), "wss://hydra.tail1234.ts.net") {
				t.Fatalf("real webui asset %s lost CSP", e.Name())
			}
			t.Logf("real webui asset %s: %d B -> %d B (%.1f%% saved)", e.Name(), info.Size(), wRec.Body.Len(), (1-float64(wRec.Body.Len())/float64(info.Size()))*100)
			break
		}
	}
}

func hasVaryToken(h http.Header, want string) bool {
	for _, v := range h.Values("Vary") {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), want) {
				return true
			}
		}
	}
	return false
}

func BenchmarkGzipMiddleware100KBJSON(b *testing.B) {
	mdBlock := "## Summary\n\n- Verified `internal/hub/compress/gzip.go` middleware order inside `security.Wrap`.\n- Confirmed NDJSON streaming flush delivers machine A before machine B.\n\n```go\nfunc Wrap(next http.Handler) http.Handler { return next }\n```\n"
	msgs := make([]map[string]any, 420)
	for i := range msgs {
		msgs[i] = map[string]any{
			"seq":      i + 1,
			"role":     "assistant",
			"markdown": fmt.Sprintf("Turn %d: %s", i+1, mdBlock),
		}
	}
	payload, _ := json.Marshal(map[string]any{"messages": msgs})

	handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(payload)
	}))

	req := httptest.NewRequest(http.MethodPost, "/api/machines/m_bench/rpc", nil)
	req.Header.Set("Accept-Encoding", "gzip")

	// Measure once for metric reporting.
	probeRec := httptest.NewRecorder()
	handler.ServeHTTP(probeRec, req)
	compressedBytes := probeRec.Body.Len()

	b.ReportAllocs()
	b.SetBytes(int64(len(payload)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
	}
	b.StopTimer()
	b.ReportMetric(float64(len(payload)), "raw_B")
	b.ReportMetric(float64(compressedBytes), "gz_B")
	b.ReportMetric((1.0-float64(compressedBytes)/float64(len(payload)))*100, "saved_%")
}

func BenchmarkGzipMiddlewareSmallJSONPassthrough(b *testing.B) {
	payload := []byte(`{"type":"rpc_response","machine_id":"m1","action":"set_mode","payload":{"ok":true}}`)
	handler := Wrap(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(payload)
	}))

	req := httptest.NewRequest(http.MethodPost, "/api/machines/m1/rpc", nil)
	req.Header.Set("Accept-Encoding", "gzip")

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
	}
}
