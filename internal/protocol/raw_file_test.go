package protocol

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestIsAllowedRawBinaryMIME(t *testing.T) {
	allowed := []string{
		"image/png",
		"image/jpeg",
		"image/gif",
		"image/webp",
		"image/bmp",
		"image/x-icon",
		"image/avif",
		"application/pdf",
	}
	for _, m := range allowed {
		if !IsAllowedRawBinaryMIME(m) {
			t.Fatalf("expected %q to be allowed", m)
		}
	}

	disallowed := []string{
		"",
		"image/svg+xml",
		"text/html",
		"text/plain",
		"application/javascript",
		"application/json",
		"application/octet-stream",
		"IMAGE/PNG",
		"image/png; charset=utf-8",
		"image/png\r\nX-Injected: 1",
	}
	for _, m := range disallowed {
		if IsAllowedRawBinaryMIME(m) {
			t.Fatalf("expected %q to be disallowed", m)
		}
	}
}

func TestEncodeDecodeRawFileFrameAndMalformedBounds(t *testing.T) {
	body := []byte("%PDF-1.7\nhello binary stream\n")
	hdr := RawFileFrameHeader{
		ID:       "req-123",
		Path:     "docs/spec.pdf",
		MIMEType: "application/pdf",
		Size:     int64(len(body)),
		ETag:     `"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"`,
	}

	encoded, err := EncodeRawFileFrame(hdr, body)
	if err != nil {
		t.Fatalf("EncodeRawFileFrame: %v", err)
	}
	gotHdr, gotBody, err := DecodeRawFileFrame(encoded)
	if err != nil {
		t.Fatalf("DecodeRawFileFrame: %v", err)
	}
	if gotHdr != hdr {
		t.Fatalf("header mismatch:\n got: %+v\nwant: %+v", gotHdr, hdr)
	}
	if !bytes.Equal(gotBody, body) {
		t.Fatalf("body mismatch")
	}

	// Disallowed MIME must fail encoding.
	badMIMEHdr := hdr
	badMIMEHdr.MIMEType = "image/svg+xml"
	if _, err := EncodeRawFileFrame(badMIMEHdr, body); err == nil {
		t.Fatalf("expected EncodeRawFileFrame to reject image/svg+xml")
	}

	// Malformed frames must fail cleanly without panicking.
	malformed := []struct {
		name string
		raw  []byte
	}{
		{"too short", []byte("HYB1")},
		{"wrong magic", []byte("NOPE\x00\x00\x00\x02{}")},
		{"zero headerLen", []byte("HYB1\x00\x00\x00\x00")},
		{"headerLen > 16KiB", func() []byte {
			b := make([]byte, 16)
			copy(b[:4], RawFileFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], MaxRawFileHeaderBytes+1)
			return b
		}()},
		{"headerLen uint32 max overflow", func() []byte {
			b := make([]byte, 16)
			copy(b[:4], RawFileFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], 0xffffffff)
			return b
		}()},
		{"truncated header", func() []byte {
			b := make([]byte, 12)
			copy(b[:4], RawFileFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], 64)
			return b
		}()},
		{"invalid json header", func() []byte {
			b := make([]byte, 12)
			copy(b[:4], RawFileFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], 4)
			copy(b[8:], "{bad")
			return b
		}()},
		{"missing id", func() []byte {
			j := []byte(`{"path":"a.png","mime_type":"image/png","size":0}`)
			b := make([]byte, 8+len(j))
			copy(b[:4], RawFileFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], uint32(len(j)))
			copy(b[8:], j)
			return b
		}()},
		{"size mismatch", func() []byte {
			j := []byte(`{"id":"r1","path":"a.png","mime_type":"image/png","size":999}`)
			b := make([]byte, 8+len(j)+3)
			copy(b[:4], RawFileFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], uint32(len(j)))
			copy(b[8:], j)
			copy(b[8+len(j):], "abc")
			return b
		}()},
	}

	for _, tc := range malformed {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, err := DecodeRawFileFrame(tc.raw); err == nil {
				t.Fatalf("expected DecodeRawFileFrame error for %s", tc.name)
			}
		})
	}
}
