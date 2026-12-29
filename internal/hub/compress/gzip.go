package compress

import (
	"bufio"
	"compress/gzip"
	"io"
	"net"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
)

const (
	// MinCompressBytes is the minimum response payload size for non-streaming
	// HTTP gzip compression. Responses smaller than this threshold are sent
	// uncompressed to avoid header/CPU overhead on tiny RPC payloads.
	MinCompressBytes = 1024

	// CompressionLevel stays within [gzip.BestSpeed, 5] for a strong DERP/mobile
	// compression ratio without level-9 CPU amplification risk.
	CompressionLevel = 5
)

var gzipWriterPool = sync.Pool{
	New: func() any {
		w, err := gzip.NewWriterLevel(io.Discard, CompressionLevel)
		if err != nil {
			panic(err)
		}
		return w
	},
}

func acquireGzipWriter(dst io.Writer) *gzip.Writer {
	gz := gzipWriterPool.Get().(*gzip.Writer)
	gz.Reset(dst)
	return gz
}

func releaseGzipWriter(gz *gzip.Writer, closeStream bool) {
	if gz == nil {
		return
	}
	if closeStream {
		_ = gz.Close()
	}
	// Always detach the previous http.ResponseWriter before pooling (Pure Relay hygiene).
	gz.Reset(io.Discard)
	gzipWriterPool.Put(gz)
}

// Wrap wraps next with HTTP response-only gzip compression.
//
// Security and protocol invariants:
//   - Never decompresses client request bodies (prevents gzip-bomb MaxBytesReader bypass).
//   - Must be mounted INSIDE security.Wrap so rejected requests incur zero compression work.
//   - Directly passes through WebSocket/Upgrade requests, HEAD/Range requests, and
//     excluded routes (/api/auth/*, /api/machines/pairing-token, /api/machines/enroll,
//     /api/machines/*/files/raw, /api/machines/*/files/stream, /ws/*, /healthz)
//     without wrapping the ResponseWriter.
//   - Compresses only explicit allowlisted MIME types, skips 1xx/204/304 and already-encoded
//     responses, enforces MinCompressBytes for non-streaming responses, and commits gzip headers
//     before the first Flush() on streaming application/x-ndjson responses.
func Wrap(next http.Handler) http.Handler {
	if next == nil {
		panic("compress.Wrap: next handler must not be nil")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if shouldBypassWrapper(r) {
			next.ServeHTTP(w, r)
			return
		}

		gw := &gzipResponseWriter{
			w:           w,
			acceptsGzip: acceptsGzip(r.Header),
		}
		normalReturn := false
		defer func() {
			gw.finish(normalReturn)
		}()

		next.ServeHTTP(gw, r)
		normalReturn = true
	})
}

func shouldBypassWrapper(r *http.Request) bool {
	if r == nil {
		return true
	}
	if r.Method == http.MethodHead {
		return true
	}
	if hasNonEmptyHeader(r.Header, "Upgrade") || hasNonEmptyHeader(r.Header, "Range") {
		return true
	}
	if r.URL != nil && isExcludedPath(r.URL.Path) {
		return true
	}
	return false
}

func isExcludedPath(rawPath string) bool {
	if matchExcludedPath(rawPath) {
		return true
	}
	clean := path.Clean("/" + rawPath)
	return clean != rawPath && matchExcludedPath(clean)
}

func matchExcludedPath(p string) bool {
	trimmed := strings.TrimRight(p, "/")
	if trimmed == "" {
		return false
	}
	if trimmed == "/healthz" ||
		trimmed == "/ws" || strings.HasPrefix(trimmed, "/ws/") ||
		trimmed == "/api/auth" || strings.HasPrefix(trimmed, "/api/auth/") ||
		trimmed == "/api/machines/pairing-token" ||
		trimmed == "/api/machines/enroll" {
		return true
	}
	if strings.HasPrefix(trimmed, "/api/machines/") &&
		(strings.HasSuffix(trimmed, "/files/raw") || strings.HasSuffix(trimmed, "/files/stream")) {
		return true
	}
	return false
}

func hasNonEmptyHeader(h http.Header, key string) bool {
	if h == nil {
		return false
	}
	for _, v := range h.Values(key) {
		if strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}

// acceptsGzip parses Accept-Encoding per RFC 9110 Section 12.5.3.
// Explicit gzip;q=0 is always rejected (even if wildcard * is present).
func acceptsGzip(h http.Header) bool {
	if h == nil {
		return false
	}
	var (
		hasGzip bool
		gzipQ   float64
		gzipZero bool
		hasStar bool
		starQ   float64
		starZero bool
	)

	for _, headerVal := range h.Values("Accept-Encoding") {
		for _, rawItem := range strings.Split(headerVal, ",") {
			item := strings.TrimSpace(rawItem)
			if item == "" {
				continue
			}
			parts := strings.Split(item, ";")
			coding := strings.ToLower(strings.TrimSpace(parts[0]))
			if coding == "" {
				continue
			}

			q := 1.0
			valid := true
			for _, rawParam := range parts[1:] {
				param := strings.TrimSpace(rawParam)
				if param == "" {
					continue
				}
				k, v, hasEq := strings.Cut(param, "=")
				if !hasEq {
					continue
				}
				if strings.EqualFold(strings.TrimSpace(k), "q") {
					parsedQ, ok := parseQValue(strings.TrimSpace(v))
					if !ok {
						valid = false
						break
					}
					q = parsedQ
				}
			}
			if !valid {
				// Fail-closed if an explicit gzip entry carries an invalid q-value.
				if coding == "gzip" {
					hasGzip = true
					gzipZero = true
				}
				continue
			}

			switch coding {
			case "gzip":
				hasGzip = true
				if q == 0 {
					gzipZero = true
				} else if q > gzipQ {
					gzipQ = q
				}
			case "*":
				hasStar = true
				if q == 0 {
					starZero = true
				} else if q > starQ {
					starQ = q
				}
			}
		}
	}

	if hasGzip {
		return !gzipZero && gzipQ > 0
	}
	if hasStar {
		return !starZero && starQ > 0
	}
	return false
}

// parseQValue validates RFC 9110 Section 12.4.2 qvalue grammar:
//
//	qvalue = ( "0" [ "." 0*3DIGIT ] ) / ( "1" [ "." 0*3("0") ] )
func parseQValue(s string) (float64, bool) {
	if s == "" || len(s) > 5 {
		return 0, false
	}
	switch s[0] {
	case '0':
		if len(s) == 1 {
			return 0, true
		}
		if s[1] != '.' {
			return 0, false
		}
		for i := 2; i < len(s); i++ {
			if s[i] < '0' || s[i] > '9' {
				return 0, false
			}
		}
	case '1':
		if len(s) == 1 {
			return 1, true
		}
		if s[1] != '.' {
			return 0, false
		}
		for i := 2; i < len(s); i++ {
			if s[i] != '0' {
				return 0, false
			}
		}
	default:
		return 0, false
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

func parseMediaType(ct string) string {
	ct = strings.TrimSpace(ct)
	if ct == "" {
		return ""
	}
	if idx := strings.IndexByte(ct, ';'); idx >= 0 {
		ct = ct[:idx]
	}
	return strings.ToLower(strings.TrimSpace(ct))
}

func isCompressibleMediaType(mediaType string) bool {
	if mediaType == "" {
		return false
	}
	if strings.HasPrefix(mediaType, "text/") {
		return true
	}
	switch mediaType {
	case "application/json",
		"application/x-ndjson",
		"application/javascript",
		"application/manifest+json",
		"application/xml",
		"image/svg+xml":
		return true
	default:
		return false
	}
}

func isStreamingMediaType(mediaType string) bool {
	return mediaType == "application/x-ndjson"
}

func statusDisallowsBody(code int) bool {
	return (code >= 100 && code < 200) || code == http.StatusNoContent || code == http.StatusNotModified
}

func addVaryAcceptEncoding(h http.Header) {
	for _, v := range h.Values("Vary") {
		for _, tok := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(tok), "Accept-Encoding") {
				return
			}
		}
	}
	h.Add("Vary", "Accept-Encoding")
}

func downgradeStrongETag(h http.Header) {
	if etag := strings.TrimSpace(h.Get("ETag")); strings.HasPrefix(etag, `"`) {
		h.Set("ETag", "W/"+etag)
	}
}

type writerState uint8

const (
	statePending writerState = iota
	statePassthrough
	stateCompressing
)

type gzipResponseWriter struct {
	w           http.ResponseWriter
	acceptsGzip bool
	state       writerState
	wroteHeader bool
	statusCode  int
	buf         []byte
	gz          *gzip.Writer
}

var (
	_ http.ResponseWriter = (*gzipResponseWriter)(nil)
	_ http.Flusher        = (*gzipResponseWriter)(nil)
	_ http.Hijacker       = (*gzipResponseWriter)(nil)
)

// Unwrap exposes the underlying http.ResponseWriter for http.ResponseController.
func (gw *gzipResponseWriter) Unwrap() http.ResponseWriter {
	return gw.w
}

func (gw *gzipResponseWriter) Header() http.Header {
	return gw.w.Header()
}

func (gw *gzipResponseWriter) WriteHeader(code int) {
	if gw.state != statePending {
		return
	}
	// Forward 1xx informational responses (except 101) without finalizing the main response.
	if code >= 100 && code < 200 {
		if code == http.StatusSwitchingProtocols {
			gw.state = statePassthrough
			gw.wroteHeader = true
			gw.statusCode = code
		}
		gw.w.WriteHeader(code)
		return
	}
	if gw.wroteHeader {
		return
	}
	gw.wroteHeader = true
	gw.statusCode = code

	if statusDisallowsBody(code) || strings.TrimSpace(gw.Header().Get("Content-Encoding")) != "" {
		gw.state = statePassthrough
		gw.w.WriteHeader(code)
		return
	}

	rawCT := gw.Header().Get("Content-Type")
	mediaType := parseMediaType(rawCT)
	if mediaType == "" {
		// Defer until first Write so Content-Type can be sniffed from uncompressed bytes.
		return
	}
	if !isCompressibleMediaType(mediaType) {
		gw.state = statePassthrough
		gw.w.WriteHeader(code)
		return
	}

	addVaryAcceptEncoding(gw.Header())
	if !gw.acceptsGzip {
		gw.state = statePassthrough
		gw.w.WriteHeader(code)
		return
	}

	// Streaming NDJSON responses (e.g. GET /api/machines/sessions/stream) call WriteHeader(200)
	// followed immediately by Flush() before writing the first line. Commit gzip headers now so
	// the initial Flush() never emits headers without Content-Encoding: gzip.
	if isStreamingMediaType(mediaType) {
		gw.startGzip(code, rawCT)
		return
	}

	// Non-streaming compressible response: stay in statePending until MinCompressBytes is
	// reached or the handler finishes/flushes.
}

func (gw *gzipResponseWriter) Write(p []byte) (int, error) {
	switch gw.state {
	case stateCompressing:
		return gw.gz.Write(p)
	case statePassthrough:
		return gw.w.Write(p)
	}

	if !gw.wroteHeader {
		gw.wroteHeader = true
		gw.statusCode = http.StatusOK
	}

	if statusDisallowsBody(gw.statusCode) || strings.TrimSpace(gw.Header().Get("Content-Encoding")) != "" {
		gw.enterPassthrough(gw.statusCode)
		return gw.w.Write(p)
	}

	rawCT := gw.Header().Get("Content-Type")
	mediaType := parseMediaType(rawCT)
	if mediaType == "" {
		if len(gw.buf) == 0 && len(p) == 0 {
			return 0, nil
		}
		rawCT = sniffContentType(gw.buf, p)
		mediaType = parseMediaType(rawCT)
	}

	if !isCompressibleMediaType(mediaType) {
		if err := gw.enterPassthroughAndWriteBuf(gw.statusCode); err != nil {
			return 0, err
		}
		return gw.w.Write(p)
	}

	addVaryAcceptEncoding(gw.Header())
	if !gw.acceptsGzip {
		if err := gw.enterPassthroughAndWriteBuf(gw.statusCode); err != nil {
			return 0, err
		}
		return gw.w.Write(p)
	}

	if isStreamingMediaType(mediaType) || len(gw.buf)+len(p) >= MinCompressBytes {
		gw.startGzip(gw.statusCode, rawCT)
		if len(gw.buf) > 0 {
			_, err := gw.gz.Write(gw.buf)
			gw.buf = nil
			if err != nil {
				return 0, err
			}
		}
		return gw.gz.Write(p)
	}

	gw.buf = append(gw.buf, p...)
	return len(p), nil
}

func (gw *gzipResponseWriter) Flush() {
	switch gw.state {
	case stateCompressing:
		_ = gw.gz.Flush()
		flushUnderlying(gw.w)
		return
	case statePassthrough:
		flushUnderlying(gw.w)
		return
	}

	// statePending: must make a final decision BEFORE flushing headers to the wire.
	code := gw.statusCode
	if !gw.wroteHeader {
		code = http.StatusOK
		gw.wroteHeader = true
		gw.statusCode = code
	}

	if statusDisallowsBody(code) || strings.TrimSpace(gw.Header().Get("Content-Encoding")) != "" {
		_ = gw.enterPassthroughAndWriteBuf(code)
		flushUnderlying(gw.w)
		return
	}

	rawCT := gw.Header().Get("Content-Type")
	mediaType := parseMediaType(rawCT)
	if mediaType == "" && len(gw.buf) > 0 {
		rawCT = http.DetectContentType(gw.buf)
		mediaType = parseMediaType(rawCT)
	}

	if isCompressibleMediaType(mediaType) {
		addVaryAcceptEncoding(gw.Header())
		if gw.acceptsGzip && (isStreamingMediaType(mediaType) || len(gw.buf) >= MinCompressBytes) {
			gw.startGzip(code, rawCT)
			if len(gw.buf) > 0 {
				_, _ = gw.gz.Write(gw.buf)
				gw.buf = nil
			}
			_ = gw.gz.Flush()
			flushUnderlying(gw.w)
			return
		}
	}

	// Non-streaming response flushed below MinCompressBytes (or non-compressible / !acceptsGzip):
	// abandon compression and flush plaintext.
	_ = gw.enterPassthroughAndWriteBuf(code)
	flushUnderlying(gw.w)
}

func (gw *gzipResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := gw.w.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	return hj.Hijack()
}

func (gw *gzipResponseWriter) startGzip(code int, detectedCT string) {
	h := gw.Header()
	if h.Get("Content-Type") == "" && detectedCT != "" {
		// Prevent net/http from sniffing compressed bytes as application/x-gzip.
		h.Set("Content-Type", detectedCT)
	}
	h.Del("Content-Length")
	downgradeStrongETag(h)
	addVaryAcceptEncoding(h)
	h.Set("Content-Encoding", "gzip")
	gw.w.WriteHeader(code)
	gw.gz = acquireGzipWriter(gw.w)
	gw.state = stateCompressing
}

func (gw *gzipResponseWriter) enterPassthrough(code int) {
	gw.state = statePassthrough
	gw.w.WriteHeader(code)
}

func (gw *gzipResponseWriter) enterPassthroughAndWriteBuf(code int) error {
	gw.state = statePassthrough
	gw.w.WriteHeader(code)
	if len(gw.buf) > 0 {
		buf := gw.buf
		gw.buf = nil
		_, err := gw.w.Write(buf)
		return err
	}
	return nil
}

func (gw *gzipResponseWriter) finish(normalReturn bool) {
	if !normalReturn {
		// Handler panicked: release pooled writer without writing trailers or buffered bytes.
		releaseGzipWriter(gw.gz, false)
		gw.gz = nil
		gw.buf = nil
		return
	}

	switch gw.state {
	case stateCompressing:
		releaseGzipWriter(gw.gz, true)
		gw.gz = nil
	case statePassthrough:
		// Already written directly to underlying writer.
	case statePending:
		if !gw.wroteHeader && len(gw.buf) == 0 {
			if ct := parseMediaType(gw.Header().Get("Content-Type")); strings.TrimSpace(gw.Header().Get("Content-Encoding")) == "" && isCompressibleMediaType(ct) {
				addVaryAcceptEncoding(gw.Header())
			}
			return
		}
		code := gw.statusCode
		if code == 0 {
			code = http.StatusOK
		}
		rawCT := gw.Header().Get("Content-Type")
		mediaType := parseMediaType(rawCT)
		if mediaType == "" && len(gw.buf) > 0 {
			mediaType = parseMediaType(http.DetectContentType(gw.buf))
		}
		if !statusDisallowsBody(code) && strings.TrimSpace(gw.Header().Get("Content-Encoding")) == "" && isCompressibleMediaType(mediaType) {
			addVaryAcceptEncoding(gw.Header())
		}
		_ = gw.enterPassthroughAndWriteBuf(code)
	}
}

func flushUnderlying(w http.ResponseWriter) {
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
}

func sniffContentType(buf, p []byte) string {
	if len(buf) == 0 {
		return http.DetectContentType(p)
	}
	if len(buf) >= 512 {
		return http.DetectContentType(buf[:512])
	}
	var sample [512]byte
	n := copy(sample[:], buf)
	n += copy(sample[n:], p)
	return http.DetectContentType(sample[:n])
}
