package webui

import (
	"embed"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"path"
	"strings"
)

//go:embed all:dist
var distFS embed.FS

// Options configures embedded or directory-backed Web UI HTTP serving behavior.
type Options struct {
	PublicURL string
	// StaticFS overrides the embedded dist assets when non-nil (for example an
	// *os.Root-backed fs.FS pointing at extracted mobile shared web assets).
	StaticFS fs.FS
}

// ContentSecurityPolicy is the strict default CSP enforced when no --public-url is supplied.
// script-src intentionally omits 'unsafe-inline' and 'unsafe-eval', allowing only
// same-origin scripts and WebAssembly compilation ('wasm-unsafe-eval' for Argon2id).
const ContentSecurityPolicy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"

// BuildContentSecurityPolicy builds the strict CSP header value, deriving an exact
// ws:// or wss:// connect-src origin from publicURL (never wildcard ws:/wss:).
func BuildContentSecurityPolicy(publicURL string) string {
	connectSrc := "'self'"
	if wsOrigin := deriveExactWSOrigin(publicURL); wsOrigin != "" {
		connectSrc += " " + wsOrigin
	}
	return "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src " + connectSrc + "; frame-src 'self' blob:; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
}

func deriveExactWSOrigin(rawPublicURL string) string {
	trimmed := strings.TrimSpace(rawPublicURL)
	if trimmed == "" || strings.ContainsAny(trimmed, "; \t\r\n*") {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || u.User != nil {
		return ""
	}
	var wsScheme string
	var defaultPort string
	switch strings.ToLower(u.Scheme) {
	case "https":
		wsScheme = "wss"
		defaultPort = "443"
	case "http":
		wsScheme = "ws"
		defaultPort = "80"
	default:
		return ""
	}
	hostname := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if hostname == "" || strings.ContainsAny(hostname, "; \t\r\n*") {
		return ""
	}
	port := u.Port()
	var hostPart string
	if port != "" && port != defaultPort {
		hostPart = net.JoinHostPort(hostname, port)
	} else if strings.Contains(hostname, ":") {
		hostPart = "[" + hostname + "]"
	} else {
		hostPart = hostname
	}
	return wsScheme + "://" + hostPart
}

// Handler serves the embedded Web UI assets with SPA fallback to index.html,
// while strictly isolating /api and /ws namespaces.
func Handler() http.Handler {
	return HandlerWithOptions(Options{})
}

// HandlerWithOptions serves Web UI assets (from opts.StaticFS when provided,
// otherwise the embedded dist FS) with a strict CSP tailored to opts.PublicURL
// (exact ws(s)://<public-host> connect-src without wildcards).
func HandlerWithOptions(opts Options) http.Handler {
	sub := opts.StaticFS
	if sub == nil {
		var err error
		sub, err = fs.Sub(distFS, "dist")
		if err != nil {
			panic(err)
		}
	}
	fileServer := http.FileServer(http.FS(sub))
	cspHeader := BuildContentSecurityPolicy(opts.PublicURL)

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		cleanPath := path.Clean("/" + p)
		if isReservedPath(p) || isReservedPath(cleanPath) {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}

		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", cspHeader)

		clean := strings.TrimPrefix(cleanPath, "/")
		if clean != "" && clean != "." && !strings.HasSuffix(clean, "/.gitkeep") && clean != ".gitkeep" {
			if f, err := sub.Open(clean); err == nil {
				info, statErr := f.Stat()
				_ = f.Close()
				if statErr == nil && !info.IsDir() {
					switch {
					case clean == "sw.js":
						w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
						w.Header().Set("Cache-Control", "no-cache")
					case clean == "manifest.webmanifest":
						w.Header().Set("Content-Type", "application/manifest+json; charset=utf-8")
						w.Header().Set("Cache-Control", "no-cache")
					case clean == "theme-init.js":
						w.Header().Set("Cache-Control", "no-cache")
					case strings.HasPrefix(clean, "assets/"):
						if strings.HasSuffix(clean, ".mjs") {
							w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
						}
						w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
					}
					fileServer.ServeHTTP(w, r)
					return
				}
			}
		}

		index, err := fs.ReadFile(sub, "index.html")
		if err != nil {
			http.Error(w, "web ui not built", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)
		if r.Method != http.MethodHead {
			_, _ = w.Write(index)
		}
	})
}

func isReservedPath(p string) bool {
	return p == "/api" || strings.HasPrefix(p, "/api/") || p == "/ws" || strings.HasPrefix(p, "/ws/")
}
