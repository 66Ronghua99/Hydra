package protocol

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"strings"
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

func TestChunkedRawFileFrameEncodeDecodeAndBounds(t *testing.T) {
	if RawFileChunkSize != 128<<10 {
		t.Fatalf("RawFileChunkSize = %d, want %d", RawFileChunkSize, 128<<10)
	}
	if MaxRawFileChunks != 1024 {
		t.Fatalf("MaxRawFileChunks = %d, want 1024", MaxRawFileChunks)
	}

	// Verify omitempty backward compatibility on request and single-frame header JSON.
	legacyReqJSON, err := json.Marshal(FileReadRawRequest{ProjectPath: "/repo", Path: "a.pdf"})
	if err != nil {
		t.Fatalf("marshal legacy FileReadRawRequest: %v", err)
	}
	if strings.Contains(string(legacyReqJSON), "chunked") {
		t.Fatalf("expected chunked=false omitted from JSON, got %s", string(legacyReqJSON))
	}
	chunkedReqJSON, err := json.Marshal(FileReadRawRequest{ProjectPath: "/repo", Path: "a.pdf", Chunked: true})
	if err != nil {
		t.Fatalf("marshal chunked FileReadRawRequest: %v", err)
	}
	if !strings.Contains(string(chunkedReqJSON), `"chunked":true`) {
		t.Fatalf("expected chunked:true in JSON, got %s", string(chunkedReqJSON))
	}

	singleHdrJSON, err := json.Marshal(RawFileFrameHeader{
		ID: "r1", Path: "a.png", MIMEType: "image/png", Size: 4,
	})
	if err != nil {
		t.Fatalf("marshal single RawFileFrameHeader: %v", err)
	}
	if strings.Contains(string(singleHdrJSON), "chunk_index") || strings.Contains(string(singleHdrJSON), "total_chunks") {
		t.Fatalf("expected chunk fields omitted for single frame, got %s", string(singleHdrJSON))
	}

	// Valid multi-chunk round-trip (3 chunks totaling 300 bytes).
	full := bytes.Repeat([]byte("ABCDEF1234"), 30) // 300 B
	chunks := [][]byte{full[:120], full[120:240], full[240:]}
	var reassembled []byte
	for idx, c := range chunks {
		hdr := RawFileFrameHeader{
			ID:          "req-chunked-1",
			Path:        "paper/main.pdf",
			MIMEType:    "application/pdf",
			Size:        int64(len(full)),
			ETag:        `"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"`,
			ChunkIndex:  idx,
			TotalChunks: len(chunks),
		}
		frame, err := EncodeRawFileFrame(hdr, c)
		if err != nil {
			t.Fatalf("EncodeRawFileFrame chunk %d: %v", idx, err)
		}
		gotHdr, gotBody, err := DecodeRawFileFrame(frame)
		if err != nil {
			t.Fatalf("DecodeRawFileFrame chunk %d: %v", idx, err)
		}
		if gotHdr != hdr {
			t.Fatalf("chunk %d header mismatch: got %+v want %+v", idx, gotHdr, hdr)
		}
		if !bytes.Equal(gotBody, c) {
			t.Fatalf("chunk %d body mismatch", idx)
		}
		reassembled = append(reassembled, gotBody...)
	}
	if !bytes.Equal(reassembled, full) {
		t.Fatalf("reassembled bytes mismatch")
	}

	// Exhaustive invalid bounds for EncodeRawFileFrame and DecodeRawFileFrame.
	makeRawFrame := func(hdr RawFileFrameHeader, body []byte) []byte {
		j, _ := json.Marshal(hdr)
		b := make([]byte, 8+len(j)+len(body))
		copy(b[:4], RawFileFrameMagic)
		binary.BigEndian.PutUint32(b[4:8], uint32(len(j)))
		copy(b[8:8+len(j)], j)
		copy(b[8+len(j):], body)
		return b
	}

	invalidCases := []struct {
		name string
		hdr  RawFileFrameHeader
		body []byte
	}{
		{
			name: "single frame with non-zero chunk_index",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: 3, ChunkIndex: 1, TotalChunks: 0},
			body: []byte("abc"),
		},
		{
			name: "negative total_chunks",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: 3, ChunkIndex: 0, TotalChunks: -1},
			body: []byte("abc"),
		},
		{
			name: "total_chunks exceeds max",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: 3, ChunkIndex: 0, TotalChunks: MaxRawFileChunks + 1},
			body: []byte("abc"),
		},
		{
			name: "negative chunk_index",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: 10, ChunkIndex: -1, TotalChunks: 2},
			body: []byte("abc"),
		},
		{
			name: "chunk_index equals total_chunks",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: 10, ChunkIndex: 2, TotalChunks: 2},
			body: []byte("abc"),
		},
		{
			name: "chunked zero declared size",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: 0, ChunkIndex: 0, TotalChunks: 2},
			body: []byte("abc"),
		},
		{
			name: "chunked negative declared size",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: -5, ChunkIndex: 0, TotalChunks: 2},
			body: []byte("abc"),
		},
		{
			name: "chunked size exceeds 10MiB",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: MaxRawFilePayloadBytes + 1, ChunkIndex: 0, TotalChunks: 2},
			body: []byte("abc"),
		},
		{
			name: "chunked empty body",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: 10, ChunkIndex: 0, TotalChunks: 2},
			body: nil,
		},
		{
			name: "chunked body larger than declared size",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: 2, ChunkIndex: 0, TotalChunks: 2},
			body: []byte("abc"),
		},
		{
			name: "single chunk declared size mismatch",
			hdr:  RawFileFrameHeader{ID: "r1", Path: "a.pdf", MIMEType: "application/pdf", Size: MaxRawFilePayloadBytes, ChunkIndex: 0, TotalChunks: 1},
			body: []byte("x"),
		},
	}

	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := EncodeRawFileFrame(tc.hdr, tc.body); err == nil {
				t.Fatalf("expected EncodeRawFileFrame error for %s", tc.name)
			}
			if _, _, err := DecodeRawFileFrame(makeRawFrame(tc.hdr, tc.body)); err == nil {
				t.Fatalf("expected DecodeRawFileFrame error for %s", tc.name)
			}
		})
	}

	// Disallowed MIME in chunked mode must be rejected by EncodeRawFileFrame.
	if _, err := EncodeRawFileFrame(RawFileFrameHeader{
		ID: "r1", Path: "x.svg", MIMEType: "image/svg+xml", Size: 10, ChunkIndex: 0, TotalChunks: 2,
	}, []byte("<svg>")); err == nil {
		t.Fatalf("expected EncodeRawFileFrame to reject disallowed MIME in chunked mode")
	}
}
