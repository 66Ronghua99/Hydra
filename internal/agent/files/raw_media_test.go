package files

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestReadMediaRawAllowlistAnonymousETagAnd304(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(filepath.Join(proj, "sub"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	svc := newTestService(t, root)

	pngBytes := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, []byte("png-payload-v1")...)
	pdfBytes := []byte("%PDF-1.7\n%sample pdf content\n")
	avifBytes := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'a', 'v', 'i', 'f', 0, 0, 0, 0, 'm', 'i', 'f', '1', 'a', 'v', 'i', 'f'}

	samples := []struct {
		rel      string
		data     []byte
		wantMIME string
	}{
		{"a.png", pngBytes, "image/png"},
		{"sub/b.png", pngBytes, "image/png"},
		{"doc.pdf", pdfBytes, "application/pdf"},
		{"pic.jpg", []byte{0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10}, "image/jpeg"},
		{"anim.gif", []byte("GIF89a\x01\x00\x01\x00"), "image/gif"},
		{"img.webp", []byte("RIFF\x10\x00\x00\x00WEBPVP8 "), "image/webp"},
		{"bmp.bmp", []byte("BM\x10\x00\x00\x00"), "image/bmp"},
		{"fav.ico", []byte{0x00, 0x00, 0x01, 0x00, 0x01, 0x00}, "image/x-icon"},
		{"photo.avif", avifBytes, "image/avif"},
	}

	var etags []string
	for _, s := range samples {
		full := filepath.Join(proj, filepath.FromSlash(s.rel))
		if err := os.WriteFile(full, s.data, 0o644); err != nil {
			t.Fatalf("write %s: %v", s.rel, err)
		}
		res, rpcErr := svc.ReadMediaRaw(proj, s.rel, "")
		if rpcErr != nil {
			t.Fatalf("ReadMediaRaw(%s) failed: %+v", s.rel, rpcErr)
		}
		if res.NotModified || res.MIMEType != s.wantMIME || !bytes.Equal(res.Data, s.data) || res.Size != int64(len(s.data)) {
			t.Fatalf("ReadMediaRaw(%s) unexpected result: mime=%q size=%d notMod=%v", s.rel, res.MIMEType, res.Size, res.NotModified)
		}
		sum := sha256.Sum256(s.data)
		wantETag := `"sha256:` + hex.EncodeToString(sum[:]) + `"`
		if res.ETag != wantETag {
			t.Fatalf("ReadMediaRaw(%s) ETag=%q, want %q", s.rel, res.ETag, wantETag)
		}
		etags = append(etags, res.ETag)
	}

	// Anonymous content-hash ETag invariant: identical content in a.png and sub/b.png
	// produces the EXACT same ETag (zero path/inode/mtime leakage).
	if etags[0] != etags[1] {
		t.Fatalf("expected identical content at different paths to have identical ETag: %q vs %q", etags[0], etags[1])
	}

	// Exact, weak W/, and comma-list If-None-Match return 304 without Data.
	for _, inm := range []string{
		etags[0],
		"W/" + etags[0],
		`"sha256:0000000000000000000000000000000000000000000000000000000000000000", ` + etags[0],
	} {
		nm, rpcErr := svc.ReadMediaRaw(proj, "a.png", inm)
		if rpcErr != nil {
			t.Fatalf("304 ReadMediaRaw(%q) error: %+v", inm, rpcErr)
		}
		if !nm.NotModified || len(nm.Data) != 0 || nm.ETag != etags[0] {
			t.Fatalf("expected 304 NotModified for %q, got %+v", inm, nm)
		}
	}

	// Wildcard "*" MUST be unconditionally rejected (never returns 304).
	for _, badINM := range []string{"*", " * ", etags[0] + ", *"} {
		res, rpcErr := svc.ReadMediaRaw(proj, "a.png", badINM)
		if rpcErr != nil {
			t.Fatalf("ReadMediaRaw(%q) error: %+v", badINM, rpcErr)
		}
		if res.NotModified || !bytes.Equal(res.Data, pngBytes) {
			t.Fatalf("If-None-Match=%q must NEVER match wildcard and return 304", badINM)
		}
	}

	// Overlong If-None-Match (> 1024 B) returns ERR_BAD_REQUEST.
	if _, rpcErr := svc.ReadMediaRaw(proj, "a.png", strings.Repeat("a", protocol.MaxIfNoneMatchBytes+1)); rpcErr == nil || rpcErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST for >1024B If-None-Match, got %+v", rpcErr)
	}
}

func TestReadMediaRawSecurityBoundariesAndPre304Validation(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "proj")
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir proj: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	svc := newTestService(t, root)

	pngBytes := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, []byte("real-png")...)
	sum := sha256.Sum256(pngBytes)
	validETag := `"sha256:` + hex.EncodeToString(sum[:]) + `"`

	// 1. Secret files (even containing valid PNG bytes!) MUST return ERR_PATH_FORBIDDEN even with matching ETag.
	if err := os.WriteFile(filepath.Join(proj, ".env"), pngBytes, 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "id_rsa"), pngBytes, 0o600); err != nil {
		t.Fatalf("write id_rsa: %v", err)
	}
	for _, secret := range []string{".env", "id_rsa"} {
		if _, rpcErr := svc.ReadMediaRaw(proj, secret, validETag); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
			t.Fatalf("secret %s expected ERR_PATH_FORBIDDEN even with valid ETag, got %+v", secret, rpcErr)
		}
	}

	// 2. Symlink escaping project MUST return ERR_PATH_FORBIDDEN even with matching ETag (security before 304).
	outsidePNG := filepath.Join(outside, "escape.png")
	if err := os.WriteFile(outsidePNG, pngBytes, 0o644); err != nil {
		t.Fatalf("write outside png: %v", err)
	}
	escapeLink := filepath.Join(proj, "escape.png")
	if err := os.Symlink(outsidePNG, escapeLink); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, rpcErr := svc.ReadMediaRaw(proj, "escape.png", validETag); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
		t.Fatalf("symlink escape expected ERR_PATH_FORBIDDEN even with valid ETag, got %+v", rpcErr)
	}

	// 3. SVG, HTML, text disguised as .png, and non-allowlisted binary MUST return ERR_UNSUPPORTED_MEDIA.
	if err := os.WriteFile(filepath.Join(proj, "icon.svg"), []byte(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`), 0o644); err != nil {
		t.Fatalf("write svg: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "fake.png"), []byte("<html><body>not a png</body></html>"), 0o644); err != nil {
		t.Fatalf("write fake.png: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "evil.pdf"), []byte{0x7f, 'E', 'L', 'F', 0x02, 0x01}, 0o644); err != nil {
		t.Fatalf("write evil.pdf: %v", err)
	}
	for _, nonMedia := range []string{"icon.svg", "fake.png", "evil.pdf"} {
		if _, rpcErr := svc.ReadMediaRaw(proj, nonMedia, ""); rpcErr == nil || rpcErr.Code != protocol.ErrUnsupportedMedia {
			t.Fatalf("%s expected ERR_UNSUPPORTED_MEDIA, got %+v", nonMedia, rpcErr)
		}
	}

	// 4. > 10 MiB PDF MUST return ERR_PAYLOAD_TOO_LARGE (maps to HTTP 413).
	oversized := make([]byte, MaxBinaryFileReadBytes+1)
	copy(oversized, "%PDF-1.7\n")
	if err := os.WriteFile(filepath.Join(proj, "huge.pdf"), oversized, 0o644); err != nil {
		t.Fatalf("write huge.pdf: %v", err)
	}
	if _, rpcErr := svc.ReadMediaRaw(proj, "huge.pdf", ""); rpcErr == nil || rpcErr.Code != protocol.ErrPayloadTooLarge {
		t.Fatalf("huge.pdf expected ERR_PAYLOAD_TOO_LARGE, got %+v", rpcErr)
	}

	// 5. Missing file returns ERR_NOT_FOUND.
	if _, rpcErr := svc.ReadMediaRaw(proj, "missing.pdf", ""); rpcErr == nil || rpcErr.Code != protocol.ErrNotFound {
		t.Fatalf("missing.pdf expected ERR_NOT_FOUND, got %+v", rpcErr)
	}
}
