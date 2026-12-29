package protocol

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

func TestIsAllowedStreamVideoMIME(t *testing.T) {
	allowed := []string{"video/mp4", "video/quicktime", "video/webm"}
	for _, m := range allowed {
		if !IsAllowedStreamVideoMIME(m) {
			t.Fatalf("expected %q allowed", m)
		}
	}
	disallowed := []string{
		"",
		"video/x-matroska",
		"video/mpeg",
		"image/png",
		"application/pdf",
		"text/html",
		"VIDEO/MP4",
		"video/mp4; codecs=avc1",
	}
	for _, m := range disallowed {
		if IsAllowedStreamVideoMIME(m) {
			t.Fatalf("expected %q disallowed", m)
		}
	}
}

func TestEncodeDecodeMediaStreamFrameRoundTrip(t *testing.T) {
	payload := bytes.Repeat([]byte{0xde, 0xad, 0xbe, 0xef}, 1024)
	hdr := MediaStreamFrameHeader{
		ID:         "req-123",
		Path:       "videos/demo.mp4",
		MIMEType:   "video/mp4",
		TotalSize:  10 << 20,
		RangeStart: 0,
		RangeEnd:   int64(len(payload)) - 1,
		ETag:       `W/"a00000-1"`,
		StatusCode: 206,
		ChunkIndex: 0,
		Final:      true,
	}

	raw, err := EncodeMediaStreamFrame(hdr, payload)
	if err != nil {
		t.Fatalf("EncodeMediaStreamFrame: %v", err)
	}
	if string(raw[:4]) != MediaStreamFrameMagic {
		t.Fatalf("magic = %q, want %q", string(raw[:4]), MediaStreamFrameMagic)
	}

	gotHdr, gotBody, err := DecodeMediaStreamFrame(raw)
	if err != nil {
		t.Fatalf("DecodeMediaStreamFrame: %v", err)
	}
	if gotHdr != hdr {
		t.Fatalf("header mismatch:\ngot:  %+v\nwant: %+v", gotHdr, hdr)
	}
	if !bytes.Equal(gotBody, payload) {
		t.Fatalf("body mismatch: got %d bytes, want %d", len(gotBody), len(payload))
	}
}

func TestEncodeDecodeMediaStreamFrameBoundsAndRejections(t *testing.T) {
	validHdr := MediaStreamFrameHeader{
		ID:         "req-1",
		Path:       "clip.webm",
		MIMEType:   "video/webm",
		TotalSize:  MaxVideoFileReadBytes,
		RangeStart: 0,
		RangeEnd:   MaxVideoFileReadBytes - 1,
		StatusCode: 200,
		ChunkIndex: 0,
	}
	maxChunk := bytes.Repeat([]byte("v"), MediaStreamChunkSize)
	if _, err := EncodeMediaStreamFrame(validHdr, maxChunk); err != nil {
		t.Fatalf("expected exact max bounds to succeed, got: %v", err)
	}

	cases := []struct {
		name string
		hdr  MediaStreamFrameHeader
		body []byte
	}{
		{
			name: "empty id",
			hdr:  MediaStreamFrameHeader{ID: "  ", MIMEType: "video/mp4", TotalSize: 100, RangeStart: 0, RangeEnd: 99, StatusCode: 200},
			body: []byte("ab"),
		},
		{
			name: "disallowed mime",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "text/html", TotalSize: 100, RangeStart: 0, RangeEnd: 99, StatusCode: 200},
			body: []byte("ab"),
		},
		{
			name: "invalid status code 416",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "video/mp4", TotalSize: 100, RangeStart: 0, RangeEnd: 99, StatusCode: 416},
			body: []byte("ab"),
		},
		{
			name: "total size exceeds 512 MiB",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "video/mp4", TotalSize: MaxVideoFileReadBytes + 1, RangeStart: 0, RangeEnd: 99, StatusCode: 206},
			body: []byte("ab"),
		},
		{
			name: "range end past total size",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "video/mp4", TotalSize: 100, RangeStart: 0, RangeEnd: 100, StatusCode: 206},
			body: []byte("ab"),
		},
		{
			name: "reversed range",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "video/mp4", TotalSize: 100, RangeStart: 50, RangeEnd: 40, StatusCode: 206},
			body: []byte("ab"),
		},
		{
			name: "chunk index out of range",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "video/mp4", TotalSize: 100, RangeStart: 0, RangeEnd: 99, StatusCode: 200, ChunkIndex: MaxMediaStreamChunks},
			body: []byte("ab"),
		},
		{
			name: "empty body",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "video/mp4", TotalSize: 100, RangeStart: 0, RangeEnd: 99, StatusCode: 200},
			body: nil,
		},
		{
			name: "body larger than chunk size",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "video/mp4", TotalSize: MaxVideoFileReadBytes, RangeStart: 0, RangeEnd: MaxVideoFileReadBytes - 1, StatusCode: 200},
			body: make([]byte, MediaStreamChunkSize+1),
		},
		{
			name: "body larger than declared range",
			hdr:  MediaStreamFrameHeader{ID: "r1", MIMEType: "video/mp4", TotalSize: 100, RangeStart: 0, RangeEnd: 1, StatusCode: 206},
			body: []byte("abc"),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := EncodeMediaStreamFrame(tc.hdr, tc.body); err == nil {
				t.Fatalf("expected error for %s", tc.name)
			}
		})
	}

	// Malformed raw frames to DecodeMediaStreamFrame.
	badFrames := [][]byte{
		nil,
		[]byte("HYM1"),
		[]byte("HYB1\x00\x00\x00\x02{}"),
		func() []byte {
			b := make([]byte, 12)
			copy(b[:4], MediaStreamFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], 0)
			return b
		}(),
		func() []byte {
			b := make([]byte, 12)
			copy(b[:4], MediaStreamFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], MaxMediaStreamHeaderBytes+1)
			return b
		}(),
		func() []byte {
			b := make([]byte, 12)
			copy(b[:4], MediaStreamFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], 100)
			return b
		}(),
		func() []byte {
			badJSON := []byte("{not-json")
			b := make([]byte, 8+len(badJSON)+2)
			copy(b[:4], MediaStreamFrameMagic)
			binary.BigEndian.PutUint32(b[4:8], uint32(len(badJSON)))
			copy(b[8:], badJSON)
			copy(b[8+len(badJSON):], []byte("ab"))
			return b
		}(),
	}
	for i, raw := range badFrames {
		if _, _, err := DecodeMediaStreamFrame(raw); err == nil {
			t.Fatalf("badFrames[%d]: expected decode error", i)
		}
	}

	// Ensure oversized header is rejected.
	hugeHdr := validHdr
	hugeHdr.Path = strings.Repeat("a", MaxMediaStreamHeaderBytes)
	if _, err := EncodeMediaStreamFrame(hugeHdr, []byte("x")); err == nil {
		t.Fatalf("expected oversized header to fail")
	}
}
