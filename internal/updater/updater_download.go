package updater

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/version"
)

func normalizeHost(h string) string {
	return strings.TrimSuffix(strings.ToLower(strings.TrimSpace(h)), ".")
}

func hasPathTraversalSegment(p string) bool {
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func (u *Updater) validateAssetURL(raw string) error {
	if raw == "" {
		return fmt.Errorf("asset_url is required")
	}
	if strings.ContainsAny(raw, "\r\n\x00") {
		return fmt.Errorf("asset_url contains control characters")
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return fmt.Errorf("parse url: %w", err)
	}
	if parsed.Host == "" || parsed.User != nil {
		return fmt.Errorf("asset_url must have a valid host without userinfo")
	}
	if parsed.Fragment != "" {
		return fmt.Errorf("asset_url must not contain a fragment")
	}
	if hasPathTraversalSegment(parsed.Path) || hasPathTraversalSegment(parsed.RawPath) {
		return fmt.Errorf("asset_url contains path traversal")
	}
	if !u.allowInsecureTestHTTP && !strings.EqualFold(parsed.Scheme, "https") {
		return fmt.Errorf("asset_url scheme %q must be https", parsed.Scheme)
	}
	if len(u.allowedURLPrefixes) == 0 {
		return fmt.Errorf("no trusted asset_url prefixes configured")
	}

	for _, pref := range u.allowedURLPrefixes {
		prefURL, err := url.Parse(pref)
		if err != nil || prefURL.Host == "" {
			continue
		}
		if !strings.EqualFold(parsed.Scheme, prefURL.Scheme) {
			continue
		}
		if !strings.EqualFold(parsed.Host, prefURL.Host) {
			continue
		}
		prefPath := prefURL.EscapedPath()
		targetPath := parsed.EscapedPath()
		cleanPref := strings.TrimSuffix(path.Clean(prefURL.Path), "/") + "/"
		cleanTarget := path.Clean(parsed.Path)
		if strings.HasPrefix(targetPath, prefPath) && len(targetPath) > len(prefPath) &&
			strings.HasPrefix(cleanTarget, cleanPref) && len(cleanTarget) > len(cleanPref) {
			return nil
		}
	}
	return fmt.Errorf("asset_url does not match any allowed prefix")
}

func (u *Updater) makeCheckRedirect(extraAllowedHost string) func(req *http.Request, via []*http.Request) error {
	extra := normalizeHost(extraAllowedHost)
	return func(req *http.Request, via []*http.Request) error {
		if len(via) > MaxRedirectHops {
			return &permanentDownloadError{err: fmt.Errorf("exceeded maximum redirect hops (%d)", MaxRedirectHops)}
		}
		if req.URL == nil || req.URL.Host == "" || req.URL.User != nil {
			return &permanentDownloadError{err: fmt.Errorf("redirect target has invalid URL")}
		}
		if !u.allowInsecureTestHTTP && !strings.EqualFold(req.URL.Scheme, "https") {
			return &permanentDownloadError{err: fmt.Errorf("redirect to non-HTTPS scheme %q blocked", req.URL.Scheme)}
		}
		if u.allowInsecureTestHTTP && !strings.EqualFold(req.URL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "http") {
			return &permanentDownloadError{err: fmt.Errorf("redirect to unsupported scheme %q blocked", req.URL.Scheme)}
		}
		host := normalizeHost(req.URL.Hostname())
		_, allowed := u.allowedRedirectHosts[host]
		if !allowed && (extra == "" || host != extra) {
			return &permanentDownloadError{err: fmt.Errorf("redirect host %q is not in allowlist", host)}
		}
		// Strip sensitive headers on redirect.
		req.Header.Del("Authorization")
		req.Header.Del("Cookie")
		return nil
	}
}

func parseStrictNonNegInt64(s string) (int64, bool) {
	if s == "" {
		return 0, false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.ParseInt(s, 10, 64)
	if err != nil || v < 0 {
		return 0, false
	}
	return v, true
}

// parseContentRange strictly parses "bytes <start>-<end>/<total>".
func parseContentRange(header string) (start, end, total int64, ok bool) {
	trimmed := strings.TrimSpace(header)
	if !strings.HasPrefix(trimmed, "bytes ") {
		return 0, 0, 0, false
	}
	spec := strings.TrimPrefix(trimmed, "bytes ")
	rangePart, totalPart, hasSlash := strings.Cut(spec, "/")
	if !hasSlash || strings.Contains(totalPart, "/") {
		return 0, 0, 0, false
	}
	startPart, endPart, hasDash := strings.Cut(rangePart, "-")
	if !hasDash || strings.Contains(endPart, "-") {
		return 0, 0, 0, false
	}
	s, ok1 := parseStrictNonNegInt64(startPart)
	e, ok2 := parseStrictNonNegInt64(endPart)
	t, ok3 := parseStrictNonNegInt64(totalPart)
	if !ok1 || !ok2 || !ok3 {
		return 0, 0, 0, false
	}
	if e < s || t <= 0 || e >= t {
		return 0, 0, 0, false
	}
	return s, e, t, true
}

func copyWithStallTimeout(
	dst io.Writer,
	src io.Reader,
	remainingAllowed int64,
	stallTimeout time.Duration,
	cancelAttempt context.CancelFunc,
) (written int64, stalled bool, writeErr error, readErr error) {
	var stallFired atomic.Bool
	timer := time.AfterFunc(stallTimeout, func() {
		stallFired.Store(true)
		cancelAttempt()
	})
	defer timer.Stop()

	buf := make([]byte, 32*1024)
	for {
		n, rErr := src.Read(buf)
		if n > 0 {
			timer.Reset(stallTimeout)
			if written+int64(n) > remainingAllowed {
				return written, false, nil, errDownloadExceedsLimit
			}
			wn, wErr := dst.Write(buf[:n])
			written += int64(wn)
			if wErr != nil {
				return written, false, wErr, nil
			}
			if wn != n {
				return written, false, io.ErrShortWrite, nil
			}
		}
		if rErr != nil {
			if errors.Is(rErr, io.EOF) {
				return written, false, nil, nil
			}
			return written, stallFired.Load(), nil, rErr
		}
	}
}

func (u *Updater) retryDelay(attempt int) time.Duration {
	base := u.retryBackoff
	if base <= 0 {
		base = InitialRetryBackoff
	}
	delay := base
	for i := 1; i < attempt; i++ {
		if delay >= MaxRetryBackoff/2 {
			delay = MaxRetryBackoff
			break
		}
		delay *= 2
	}
	if delay > MaxRetryBackoff {
		delay = MaxRetryBackoff
	}
	return delay
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func (u *Updater) downloadAndVerify(ctx context.Context, assetURL string, expectedSHA256 []byte, tempDir string) (string, error) {
	assetURL = strings.TrimSpace(assetURL)
	if err := u.validateAssetURL(assetURL); err != nil {
		return "", fmt.Errorf("invalid asset_url: %w", err)
	}

	dlCtx, cancelDL := context.WithTimeout(ctx, DownloadTimeout)
	defer cancelDL()

	u.netMu.RLock()
	rawNetCfg := u.netCfg
	u.netMu.RUnlock()
	if err := ValidateNetworkConfig(rawNetCfg, u.allowInsecureTestHTTP); err != nil {
		return "", fmt.Errorf("invalid network config: %w", err)
	}
	netCfg := NormalizeNetworkConfig(rawNetCfg)

	requestURL := assetURL
	extraAllowedHost := ""
	if netCfg.Mode == NetworkModeMirror {
		rewritten, err := RewriteMirrorURL(netCfg.MirrorURL, assetURL)
		if err != nil {
			return "", fmt.Errorf("rewrite mirror url: %w", err)
		}
		requestURL = rewritten
		extraAllowedHost = MirrorHost(netCfg.MirrorURL)
	}

	var client http.Client
	if u.opts.HTTPClient != nil {
		client = *u.opts.HTTPClient
		client.Timeout = 0
	} else {
		tr, err := NewHTTPTransport(netCfg, u.allowInsecureTestHTTP, 15*time.Second, 30*time.Second)
		if err != nil {
			return "", fmt.Errorf("build download transport: %w", sanitizeProxyError(err, netCfg.ProxyURL))
		}
		defer tr.CloseIdleConnections()
		client = http.Client{
			Transport: tr,
			Timeout:   0,
		}
	}
	client.CheckRedirect = u.makeCheckRedirect(extraAllowedHost)

	stallTimeout := u.readStallTimeout
	if stallTimeout <= 0 {
		stallTimeout = ReadStallTimeout
	}

	tmpFile, err := os.CreateTemp(tempDir, ".hydra-update-*.tar.gz")
	if err != nil {
		return "", fmt.Errorf("create temp archive file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmpFile.Chmod(0o600); err != nil {
		return "", fmt.Errorf("chmod temp archive: %w", err)
	}

	var (
		offset        int64
		etag          string
		lastModified  string
		expectedTotal int64 = -1
		completed     bool
		lastErr       error
	)

	resetFile := func() error {
		if err := tmpFile.Truncate(0); err != nil {
			return fmt.Errorf("truncate temp archive: %w", err)
		}
		if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
			return fmt.Errorf("seek temp archive: %w", err)
		}
		offset = 0
		etag = ""
		lastModified = ""
		expectedTotal = -1
		return nil
	}

	doAttempt := func() (done bool, fatalErr error, retryErr error) {
		attemptCtx, cancelAttempt := context.WithCancel(dlCtx)
		defer cancelAttempt()

		req, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, requestURL, nil)
		if err != nil {
			return false, fmt.Errorf("build download request: %w", err), nil
		}
		req.Header.Set("Accept", "application/octet-stream")
		req.Header.Set("User-Agent", "hydra-updater/"+version.Current().Version)
		if offset > 0 {
			req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
			if etag != "" {
				req.Header.Set("If-Range", etag)
			} else if lastModified != "" {
				req.Header.Set("If-Range", lastModified)
			}
		}

		resp, err := client.Do(req)
		if err != nil {
			var permErr *permanentDownloadError
			if errors.As(err, &permErr) {
				return false, fmt.Errorf("download release asset: %w", err), nil
			}
			return false, nil, fmt.Errorf("download release asset: %w", err)
		}
		defer resp.Body.Close()

		switch resp.StatusCode {
		case http.StatusPartialContent:
			if offset <= 0 {
				if rErr := resetFile(); rErr != nil {
					return false, rErr, nil
				}
				return false, nil, fmt.Errorf("unexpected HTTP 206 partial content without Range offset")
			}
			start, _, total, ok := parseContentRange(resp.Header.Get("Content-Range"))
			if !ok {
				if rErr := resetFile(); rErr != nil {
					return false, rErr, nil
				}
				return false, nil, fmt.Errorf("invalid Content-Range header %q on HTTP 206 response", resp.Header.Get("Content-Range"))
			}
			if total > u.maxDownloadBytes {
				return false, fmt.Errorf("release asset size %d exceeds maximum allowed %d bytes", total, u.maxDownloadBytes), nil
			}
			if start != offset || (expectedTotal >= 0 && total != expectedTotal) {
				if rErr := resetFile(); rErr != nil {
					return false, rErr, nil
				}
				return false, nil, fmt.Errorf("non-contiguous Content-Range start=%d total=%d (expected offset=%d total=%d)", start, total, offset, expectedTotal)
			}
			expectedTotal = total
			if v := strings.TrimSpace(resp.Header.Get("ETag")); v != "" {
				etag = v
			}
			if v := strings.TrimSpace(resp.Header.Get("Last-Modified")); v != "" {
				lastModified = v
			}
			if _, err := tmpFile.Seek(offset, io.SeekStart); err != nil {
				return false, fmt.Errorf("seek temp archive to %d: %w", offset, err), nil
			}

		case http.StatusOK:
			if resp.ContentLength > u.maxDownloadBytes {
				return false, fmt.Errorf("release asset size %d exceeds maximum allowed %d bytes", resp.ContentLength, u.maxDownloadBytes), nil
			}
			if rErr := resetFile(); rErr != nil {
				return false, rErr, nil
			}
			etag = strings.TrimSpace(resp.Header.Get("ETag"))
			lastModified = strings.TrimSpace(resp.Header.Get("Last-Modified"))
			expectedTotal = resp.ContentLength

		case http.StatusRequestedRangeNotSatisfiable:
			if rErr := resetFile(); rErr != nil {
				return false, rErr, nil
			}
			return false, nil, fmt.Errorf("download release asset: HTTP 416 range not satisfiable")

		case http.StatusRequestTimeout, http.StatusTooManyRequests:
			return false, nil, fmt.Errorf("download release asset: unexpected HTTP status %d", resp.StatusCode)

		default:
			if resp.StatusCode >= 500 && resp.StatusCode <= 599 {
				return false, nil, fmt.Errorf("download release asset: unexpected HTTP status %d", resp.StatusCode)
			}
			// Permanent 4xx (other than 408, 416, 429) or other non-retryable status.
			return false, fmt.Errorf("download release asset: unexpected HTTP status %d", resp.StatusCode), nil
		}

		remainingAllowed := u.maxDownloadBytes - offset
		written, stalled, wErr, rErr := copyWithStallTimeout(tmpFile, resp.Body, remainingAllowed, stallTimeout, cancelAttempt)
		offset += written

		if wErr != nil {
			return false, fmt.Errorf("write temp archive: %w", wErr), nil
		}
		if errors.Is(rErr, errDownloadExceedsLimit) {
			return false, fmt.Errorf("release asset exceeds maximum allowed size (%d bytes)", u.maxDownloadBytes), nil
		}
		if rErr != nil {
			if stalled {
				return false, nil, fmt.Errorf("download stalled after %s without data", stallTimeout)
			}
			return false, nil, fmt.Errorf("stream release asset: %w", rErr)
		}

		if expectedTotal >= 0 {
			if offset < expectedTotal {
				return false, nil, fmt.Errorf("unexpected EOF after %d of %d bytes", offset, expectedTotal)
			}
			if offset > expectedTotal {
				if resetErr := resetFile(); resetErr != nil {
					return false, resetErr, nil
				}
				return false, nil, fmt.Errorf("received %d bytes exceeding expected %d bytes", offset, expectedTotal)
			}
		}

		if offset == 0 {
			return false, fmt.Errorf("release asset is empty"), nil
		}
		return true, nil, nil
	}

	for attempt := 1; attempt <= MaxDownloadAttempts; attempt++ {
		if dlCtx.Err() != nil {
			lastErr = fmt.Errorf("download release asset: %w", dlCtx.Err())
			break
		}
		done, fatalErr, retryErr := doAttempt()
		if fatalErr != nil {
			return "", sanitizeProxyError(fatalErr, netCfg.ProxyURL)
		}
		if done {
			completed = true
			break
		}
		lastErr = retryErr
		if dlCtx.Err() != nil {
			break
		}
		if attempt < MaxDownloadAttempts {
			if err := sleepWithContext(dlCtx, u.retryDelay(attempt)); err != nil {
				lastErr = fmt.Errorf("download release asset: %w", err)
				break
			}
		}
	}

	if !completed {
		if lastErr == nil {
			lastErr = fmt.Errorf("download release asset failed after %d attempts", MaxDownloadAttempts)
		}
		return "", sanitizeProxyError(lastErr, netCfg.ProxyURL)
	}
	if offset <= 0 {
		return "", fmt.Errorf("release asset is empty")
	}
	if offset > u.maxDownloadBytes {
		return "", fmt.Errorf("release asset exceeds maximum allowed size (%d bytes)", u.maxDownloadBytes)
	}

	if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
		return "", fmt.Errorf("rewind temp archive: %w", err)
	}
	hasher := sha256.New()
	hashedBytes, err := io.Copy(hasher, io.LimitReader(tmpFile, u.maxDownloadBytes+1))
	if err != nil {
		return "", fmt.Errorf("hash temp archive: %w", err)
	}
	if hashedBytes == 0 {
		return "", fmt.Errorf("release asset is empty")
	}
	if hashedBytes > u.maxDownloadBytes {
		return "", fmt.Errorf("release asset exceeds maximum allowed size (%d bytes)", u.maxDownloadBytes)
	}

	actualSum := hasher.Sum(nil)
	if subtle.ConstantTimeCompare(actualSum, expectedSHA256) != 1 {
		return "", fmt.Errorf("sha256 mismatch: got %x, expected %x", actualSum, expectedSHA256)
	}

	if err := tmpFile.Close(); err != nil {
		return "", fmt.Errorf("close temp archive: %w", err)
	}

	cleanup = false
	return tmpPath, nil
}
