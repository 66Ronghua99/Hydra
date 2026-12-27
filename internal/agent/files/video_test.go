package files

import (
	"bytes"
	"encoding/binary"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func buildMinimalFTYP(major string, compat ...string) []byte {
	boxSize := uint32(16 + len(compat)*4)
	buf := make([]byte, boxSize)
	binary.BigEndian.PutUint32(buf[0:4], boxSize)
	copy(buf[4:8], "ftyp")
	copy(buf[8:12], major)
	for i, c := range compat {
		copy(buf[16+i*4:20+i*4], c)
	}
	return buf
}

func buildMinimalWebMHeader() []byte {
	// Minimal EBML header declaring DocType "webm"
	return []byte{
		0x1a, 0x45, 0xdf, 0xa3, 0x9f,
		0x42, 0x86, 0x81, 0x01,
		0x42, 0xf7, 0x81, 0x01,
		0x42, 0xf2, 0x81, 0x04,
		0x42, 0xf3, 0x81, 0x08,
		0x42, 0x82, 0x84, 'w', 'e', 'b', 'm',
		0x42, 0x87, 0x81, 0x02,
		0x42, 0x85, 0x81, 0x02,
	}
}

func TestDetectAllowedVideoMIME(t *testing.T) {
	cases := []struct {
		name     string
		probe    []byte
		wantMIME string
		wantOK   bool
	}{
		{name: "mp4_isom", probe: buildMinimalFTYP("isom", "iso2", "avc1", "mp41"), wantMIME: "video/mp4", wantOK: true},
		{name: "mp4_mp42", probe: buildMinimalFTYP("mp42", "mp41"), wantMIME: "video/mp4", wantOK: true},
		{name: "m4v", probe: buildMinimalFTYP("M4V ", "M4A ", "mp42", "isom"), wantMIME: "video/mp4", wantOK: true},
		{name: "mov_qt", probe: buildMinimalFTYP("qt  ", "qt  "), wantMIME: "video/quicktime", wantOK: true},
		{name: "webm", probe: buildMinimalWebMHeader(), wantMIME: "video/webm", wantOK: true},
		{
			name: "webm_with_ebml_void_padding_before_doctype",
			probe: []byte{
				0x1a, 0x45, 0xdf, 0xa3, 0x99, // EBML header, size = 25
				0xec, 0x86, 'p', 'a', 'd', 'd', 'i', 'n', // Void element (6 bytes)
				0x42, 0x86, 0x81, 0x01, // EBMLVersion = 1
				0x42, 0x82, 0x84, 'w', 'e', 'b', 'm', // DocType = "webm"
				0x42, 0x87, 0x81, 0x02, // DocTypeVersion = 2
			},
			wantMIME: "video/webm",
			wantOK:   true,
		},
		{
			name: "spoof_mkv_with_webm_in_void_padding",
			probe: []byte{
				0x1a, 0x45, 0xdf, 0xa3, 0x9c, // EBML header, size = 28
				0xec, 0x88, 'w', 'e', 'b', 'm', 'f', 'a', 'k', 'e', // Void containing "webm"
				0x42, 0x82, 0x88, 'm', 'a', 't', 'r', 'o', 's', 'k', 'a', // Real DocType = "matroska"
				0x42, 0x87, 0x81, 0x04,
			},
			wantOK: false,
		},
		{
			name: "spoof_ebml_uppercase_WEBM_doctype",
			probe: []byte{
				0x1a, 0x45, 0xdf, 0xa3, 0x87, // EBML header, size = 7
				0x42, 0x82, 0x84, 'W', 'E', 'B', 'M', // Uppercase must fail
			},
			wantOK: false,
		},
		{
			name: "spoof_ebml_doctype_wrong_length",
			probe: []byte{
				0x1a, 0x45, 0xdf, 0xa3, 0x88, // EBML header, size = 8
				0x42, 0x82, 0x85, 'w', 'e', 'b', 'm', '2',
			},
			wantOK: false,
		},
		{
			name: "spoof_truncated_12byte_ftyp",
			probe: []byte{
				0x00, 0x00, 0x00, 0x0c, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm',
			},
			wantOK: false,
		},
		{name: "spoof_html", probe: []byte("<html><script>alert(1)</script></html>"), wantOK: false},
		{name: "spoof_png", probe: []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}, wantOK: false},
		{name: "spoof_avif", probe: buildMinimalFTYP("avif", "mif1", "miaf"), wantOK: false},
		{name: "spoof_heic_with_isom", probe: buildMinimalFTYP("heic", "mif1", "isom"), wantOK: false},
		{name: "spoof_mkv", probe: []byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88, 'm', 'a', 't', 'r', 'o', 's', 'k', 'a'}, wantOK: false},
		{name: "empty", probe: nil, wantOK: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotMIME, gotOK := detectAllowedVideoMIME(tc.probe)
			if gotOK != tc.wantOK || gotMIME != tc.wantMIME {
				t.Fatalf("detectAllowedVideoMIME(%s) = (%q, %v), want (%q, %v)", tc.name, gotMIME, gotOK, tc.wantMIME, tc.wantOK)
			}
		})
	}
}

func TestOpenVideoRangeSecurityAndRanges(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "repo")
	outside := t.TempDir()
	if err := os.MkdirAll(filepath.Join(proj, "clips"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	// Build a ~5 MiB valid MP4 payload with deterministic marker bytes for range verification.
	mp4Header := buildMinimalFTYP("isom", "iso2", "avc1", "mp41")
	payloadSize := 5*1024*1024 + 123
	mp4Body := make([]byte, payloadSize)
	copy(mp4Body, mp4Header)
	for i := len(mp4Header); i < len(mp4Body); i++ {
		mp4Body[i] = byte((i * 31) & 0xff)
	}
	if err := os.WriteFile(filepath.Join(proj, "clips", "demo.mp4"), mp4Body, 0o644); err != nil {
		t.Fatalf("write demo.mp4: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "clips", "demo.webm"), append(buildMinimalWebMHeader(), []byte("WEBM_BODY")...), 0o644); err != nil {
		t.Fatalf("write demo.webm: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "clips", "demo.mov"), append(buildMinimalFTYP("qt  "), []byte("MOV_BODY")...), 0o644); err != nil {
		t.Fatalf("write demo.mov: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "clips", "fake.mp4"), []byte("<html>not a video</html>"), 0o644); err != nil {
		t.Fatalf("write fake.mp4: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, ".env"), mp4Header, 0o644); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(outside, "escape.mp4"), mp4Header, 0o644); err != nil {
		t.Fatalf("write outside escape.mp4: %v", err)
	}
	_ = os.Symlink(filepath.Join(outside, "escape.mp4"), filepath.Join(proj, "clips", "escape.mp4"))

	svc := newTestService(t, root)

	// 1. Safari 2-byte initial probe: Range: bytes=0-1 -> 206, exact 2 bytes.
	probeRes, rpcErr := svc.OpenVideoRange(proj, "clips/demo.mp4", protocol.FileStreamRangeRequest{
		HasRange:    true,
		RangeStart:  0,
		HasRangeEnd: true,
		RangeEnd:    1,
	})
	if rpcErr != nil {
		t.Fatalf("OpenVideoRange bytes=0-1: %v", rpcErr)
	}
	defer probeRes.Close()
	if probeRes.StatusCode != http.StatusPartialContent || probeRes.MIMEType != "video/mp4" || probeRes.RangeStart != 0 || probeRes.RangeEnd != 1 || probeRes.TotalSize != int64(payloadSize) {
		t.Fatalf("unexpected probe meta: %+v", probeRes)
	}
	got2 := make([]byte, 2)
	if _, err := io.ReadFull(probeRes.File, got2); err != nil {
		t.Fatalf("read 2 bytes: %v", err)
	}
	if !bytes.Equal(got2, mp4Body[0:2]) {
		t.Fatalf("probe bytes mismatch: got %x want %x", got2, mp4Body[0:2])
	}
	_ = probeRes.Close()

	// 2. Open-ended playback Range: bytes=0- caps at 4 MiB window.
	openRes, rpcErr := svc.OpenVideoRange(proj, "clips/demo.mp4", protocol.FileStreamRangeRequest{
		HasRange:   true,
		RangeStart: 0,
	})
	if rpcErr != nil {
		t.Fatalf("OpenVideoRange bytes=0-: %v", rpcErr)
	}
	defer openRes.Close()
	wantEnd := int64(protocol.DefaultMediaRangeWindowBytes - 1)
	if openRes.StatusCode != http.StatusPartialContent || openRes.RangeEnd != wantEnd {
		t.Fatalf("expected 4MiB cap end=%d, got status=%d end=%d", wantEnd, openRes.StatusCode, openRes.RangeEnd)
	}
	_ = openRes.Close()

	// 3. Mid-file range read verifies exact Seek positioning.
	midStart := int64(3*1024*1024 + 17)
	midEnd := midStart + 4095
	midRes, rpcErr := svc.OpenVideoRange(proj, "clips/demo.mp4", protocol.FileStreamRangeRequest{
		HasRange:    true,
		RangeStart:  midStart,
		HasRangeEnd: true,
		RangeEnd:    midEnd,
	})
	if rpcErr != nil {
		t.Fatalf("OpenVideoRange mid: %v", rpcErr)
	}
	defer midRes.Close()
	midBuf := make([]byte, midEnd-midStart+1)
	if _, err := io.ReadFull(midRes.File, midBuf); err != nil {
		t.Fatalf("read mid range: %v", err)
	}
	if !bytes.Equal(midBuf, mp4Body[midStart:midEnd+1]) {
		t.Fatalf("mid range bytes mismatch")
	}
	_ = midRes.Close()

	// 4. Download (no Range) returns full 200 [0, size-1].
	dlRes, rpcErr := svc.OpenVideoRange(proj, "clips/demo.mp4", protocol.FileStreamRangeRequest{
		Download: true,
	})
	if rpcErr != nil {
		t.Fatalf("OpenVideoRange download: %v", rpcErr)
	}
	defer dlRes.Close()
	if dlRes.StatusCode != http.StatusOK || dlRes.RangeStart != 0 || dlRes.RangeEnd != int64(payloadSize-1) {
		t.Fatalf("unexpected download range: %+v", dlRes)
	}
	_ = dlRes.Close()

	// 5. Out-of-bounds range returns 416 with TotalSize and nil File.
	oobRes, rpcErr := svc.OpenVideoRange(proj, "clips/demo.mp4", protocol.FileStreamRangeRequest{
		HasRange:   true,
		RangeStart: int64(payloadSize) + 10,
	})
	if rpcErr != nil {
		t.Fatalf("OpenVideoRange 416: %v", rpcErr)
	}
	if oobRes.StatusCode != http.StatusRequestedRangeNotSatisfiable || oobRes.File != nil || oobRes.TotalSize != int64(payloadSize) {
		t.Fatalf("expected 416 with nil File, got %+v", oobRes)
	}

	// 6. HEAD returns 200 metadata with nil File.
	headRes, rpcErr := svc.OpenVideoRange(proj, "clips/demo.mov", protocol.FileStreamRangeRequest{
		HeadOnly: true,
	})
	if rpcErr != nil {
		t.Fatalf("OpenVideoRange HEAD mov: %v", rpcErr)
	}
	if headRes.StatusCode != http.StatusOK || headRes.MIMEType != "video/quicktime" || headRes.File != nil {
		t.Fatalf("unexpected HEAD mov result: %+v", headRes)
	}

	// 7. WebM detection succeeds.
	webmRes, rpcErr := svc.OpenVideoRange(proj, "clips/demo.webm", protocol.FileStreamRangeRequest{HeadOnly: true})
	if rpcErr != nil || webmRes.MIMEType != "video/webm" {
		t.Fatalf("expected video/webm, got %+v err=%v", webmRes, rpcErr)
	}

	// 8. Spoofed .mp4, .env secret with MP4 magic, and symlink escape MUST be rejected.
	if _, err := svc.OpenVideoRange(proj, "clips/fake.mp4", protocol.FileStreamRangeRequest{}); err == nil || err.Code != protocol.ErrUnsupportedMedia {
		t.Fatalf("expected ErrUnsupportedMedia for fake.mp4, got %v", err)
	}
	if _, err := svc.OpenVideoRange(proj, ".env", protocol.FileStreamRangeRequest{}); err == nil || err.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ErrPathForbidden for .env, got %v", err)
	}
	if _, err := svc.OpenVideoRange(proj, "clips/escape.mp4", protocol.FileStreamRangeRequest{}); err == nil || err.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ErrPathForbidden for symlink escape, got %v", err)
	}
}
