package protocol

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

func FuzzDecodeRawFileFrame(f *testing.F) {
	if single, err := EncodeRawFileFrame(RawFileFrameHeader{
		ID:       "req-single",
		Path:     "assets/logo.png",
		MIMEType: "image/png",
		Size:     4,
		ETag:     `"sha256:abcd"`,
	}, []byte{0x89, 'P', 'N', 'G'}); err == nil {
		f.Add(single)
	}
	if chunked, err := EncodeRawFileFrame(RawFileFrameHeader{
		ID:          "req-chunked",
		Path:        "docs/report.pdf",
		MIMEType:    "application/pdf",
		Size:        100,
		ETag:        `"sha256:1234"`,
		ChunkIndex:  1,
		TotalChunks: 3,
	}, bytes.Repeat([]byte("A"), 32)); err == nil {
		f.Add(chunked)
	}

	makePrefixed := func(magic string, hdrLen uint32, rest []byte) []byte {
		b := make([]byte, 8+len(rest))
		copy(b[:4], magic)
		binary.BigEndian.PutUint32(b[4:8], hdrLen)
		copy(b[8:], rest)
		return b
	}

	f.Add([]byte{})
	f.Add([]byte("HYB1"))
	f.Add(makePrefixed("NOPE", 2, []byte("{}")))
	f.Add(makePrefixed(RawFileFrameMagic, 0, nil))
	f.Add(makePrefixed(RawFileFrameMagic, MaxRawFileHeaderBytes+1, []byte("{}")))
	f.Add(makePrefixed(RawFileFrameMagic, 0xffffffff, []byte("{}")))
	f.Add(makePrefixed(RawFileFrameMagic, 128, []byte(`{"id":"trunc`)))
	f.Add(makePrefixed(RawFileFrameMagic, 45, []byte(`{"id":"x","size":-1,"mime_type":"image/png"}`)))
	f.Add(makePrefixed(RawFileFrameMagic, 73, []byte(`{"id":"x","size":10,"mime_type":"image/png","chunk_index":0,"total_chunks":9999}`)))

	f.Fuzz(func(t *testing.T, raw []byte) {
		hdr, body, err := DecodeRawFileFrame(raw)
		if err != nil {
			return
		}

		// Strict boundedness & invariants on every accepted HYB1 frame.
		if strings.TrimSpace(hdr.ID) == "" {
			t.Fatalf("accepted HYB1 frame with empty ID")
		}
		if len(body) > MaxRawFilePayloadBytes {
			t.Fatalf("accepted HYB1 frame exceeding MaxRawFilePayloadBytes: %d", len(body))
		}
		if hdr.TotalChunks < 0 || hdr.TotalChunks > MaxRawFileChunks {
			t.Fatalf("accepted HYB1 frame with out-of-bounds total_chunks=%d", hdr.TotalChunks)
		}
		if hdr.TotalChunks == 0 {
			if hdr.ChunkIndex != 0 || hdr.Size < 0 || int64(len(body)) != hdr.Size {
				t.Fatalf("invalid single-frame HYB1 bounds: hdr=%+v bodyLen=%d", hdr, len(body))
			}
		} else {
			if hdr.ChunkIndex < 0 || hdr.ChunkIndex >= hdr.TotalChunks {
				t.Fatalf("invalid chunk_index: hdr=%+v", hdr)
			}
			if hdr.Size <= 0 || hdr.Size > MaxRawFilePayloadBytes {
				t.Fatalf("invalid chunked total size: hdr=%+v", hdr)
			}
			if len(body) <= 0 || int64(len(body)) > hdr.Size {
				t.Fatalf("invalid chunk bodyLen=%d for hdr=%+v", len(body), hdr)
			}
		}

		// When MIME is allowlisted, Encode -> Decode MUST round-trip cleanly.
		if IsAllowedRawBinaryMIME(hdr.MIMEType) {
			encoded, encErr := EncodeRawFileFrame(hdr, body)
			if encErr != nil {
				// Re-marshaling with Go HTML escaping could expand a near-16KiB header slightly over cap.
				if strings.Contains(encErr.Error(), "header length") {
					return
				}
				t.Fatalf("EncodeRawFileFrame failed on decoded frame %+v: %v", hdr, encErr)
			}
			hdr2, body2, decErr := DecodeRawFileFrame(encoded)
			if decErr != nil {
				t.Fatalf("DecodeRawFileFrame failed on re-encoded frame: %v", decErr)
			}
			if hdr2 != hdr || !bytes.Equal(body2, body) {
				t.Fatalf("HYB1 round-trip mismatch:\n got: %+v (%dB)\nwant: %+v (%dB)", hdr2, len(body2), hdr, len(body))
			}
		}
	})
}

func FuzzDecodeMediaStreamFrame(f *testing.F) {
	if valid, err := EncodeMediaStreamFrame(MediaStreamFrameHeader{
		ID:         "stream-1",
		Path:       "videos/demo.mp4",
		MIMEType:   "video/mp4",
		TotalSize:  1024,
		RangeStart: 0,
		RangeEnd:   15,
		ETag:       `W/"1024-1"`,
		StatusCode: 206,
		ChunkIndex: 0,
		Final:      true,
	}, bytes.Repeat([]byte{0xde, 0xad}, 8)); err == nil {
		f.Add(valid)
	}

	makePrefixed := func(magic string, hdrLen uint32, rest []byte) []byte {
		b := make([]byte, 8+len(rest))
		copy(b[:4], magic)
		binary.BigEndian.PutUint32(b[4:8], hdrLen)
		copy(b[8:], rest)
		return b
	}

	f.Add([]byte{})
	f.Add([]byte("HYM1"))
	f.Add(makePrefixed(RawFileFrameMagic, 2, []byte("{}")))
	f.Add(makePrefixed(MediaStreamFrameMagic, 0, nil))
	f.Add(makePrefixed(MediaStreamFrameMagic, MaxMediaStreamHeaderBytes+1, []byte("{}")))
	f.Add(makePrefixed(MediaStreamFrameMagic, 0xffffffff, []byte("{}")))
	f.Add(makePrefixed(MediaStreamFrameMagic, 90, []byte(`{"id":"s1","mime_type":"text/html","total_size":10,"range_start":0,"range_end":9,"status_code":200}ab`)))
	f.Add(makePrefixed(MediaStreamFrameMagic, 92, []byte(`{"id":"s1","mime_type":"video/mp4","total_size":10,"range_start":8,"range_end":2,"status_code":206}ab`)))

	f.Fuzz(func(t *testing.T, raw []byte) {
		hdr, body, err := DecodeMediaStreamFrame(raw)
		if err != nil {
			return
		}

		// Strict boundedness & security invariants on every accepted HYM1 frame.
		if strings.TrimSpace(hdr.ID) == "" {
			t.Fatalf("accepted HYM1 frame with empty ID")
		}
		if !IsAllowedStreamVideoMIME(hdr.MIMEType) {
			t.Fatalf("accepted HYM1 frame with disallowed MIME %q", hdr.MIMEType)
		}
		if hdr.StatusCode != 200 && hdr.StatusCode != 206 {
			t.Fatalf("accepted HYM1 frame with invalid status_code=%d", hdr.StatusCode)
		}
		if hdr.TotalSize <= 0 || hdr.TotalSize > MaxVideoFileReadBytes {
			t.Fatalf("accepted HYM1 frame with invalid total_size=%d", hdr.TotalSize)
		}
		if hdr.RangeStart < 0 || hdr.RangeEnd < hdr.RangeStart || hdr.RangeEnd >= hdr.TotalSize {
			t.Fatalf("accepted HYM1 frame with invalid range [%d, %d] total=%d", hdr.RangeStart, hdr.RangeEnd, hdr.TotalSize)
		}
		if hdr.ChunkIndex < 0 || hdr.ChunkIndex >= MaxMediaStreamChunks {
			t.Fatalf("accepted HYM1 frame with invalid chunk_index=%d", hdr.ChunkIndex)
		}
		rangeLen := hdr.RangeEnd - hdr.RangeStart + 1
		if len(body) <= 0 || len(body) > MediaStreamChunkSize || int64(len(body)) > rangeLen {
			t.Fatalf("accepted HYM1 frame with out-of-bounds bodyLen=%d (rangeLen=%d)", len(body), rangeLen)
		}

		// Round-trip Encode -> Decode must preserve header and bytes.
		encoded, encErr := EncodeMediaStreamFrame(hdr, body)
		if encErr != nil {
			if strings.Contains(encErr.Error(), "header length") {
				return
			}
			t.Fatalf("EncodeMediaStreamFrame failed on decoded frame %+v: %v", hdr, encErr)
		}
		hdr2, body2, decErr := DecodeMediaStreamFrame(encoded)
		if decErr != nil {
			t.Fatalf("DecodeMediaStreamFrame failed on re-encoded frame: %v", decErr)
		}
		if hdr2 != hdr || !bytes.Equal(body2, body) {
			t.Fatalf("HYM1 round-trip mismatch:\n got: %+v (%dB)\nwant: %+v (%dB)", hdr2, len(body2), hdr, len(body))
		}
	})
}
