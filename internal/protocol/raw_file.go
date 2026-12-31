package protocol

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
)

const (
	// RawFileFrameMagic prefixes Agent -> Hub binary WebSocket frames carrying
	// read-only binary media bytes without Base64 expansion.
	RawFileFrameMagic = "HYB1"

	// MaxRawFileHeaderBytes caps the JSON metadata header inside an HYB1 frame.
	MaxRawFileHeaderBytes = 16 << 10 // 16 KiB

	// MaxRawFilePayloadBytes caps chunked HYB1 raw file transfers at 64 MiB.
	MaxRawFilePayloadBytes = 64 << 20 // 64 MiB

	// RawFileChunkSize is the per-frame payload chunk size (128 KiB) used when
	// streaming large binary media over chunked HYB1 frames so concurrent RPCs
	// and WebSocket heartbeats are never head-of-line blocked.
	RawFileChunkSize = 128 << 10 // 128 KiB

	// MaxRawFileChunks caps the maximum number of chunks allowed in a single
	// chunked HYB1 transfer (64 MiB / 128 KiB = 512 chunks).
	MaxRawFileChunks = 1024

	// MaxIfNoneMatchBytes caps incoming If-None-Match headers.
	MaxIfNoneMatchBytes = 1024
)

// FileReadRawRequest is sent from Hub to Agent as a standard RPC request frame
// for GET /api/machines/{id}/files/raw. It is strictly read-only.
type FileReadRawRequest struct {
	ProjectPath string `json:"project_path"`
	Path        string `json:"path"`
	IfNoneMatch string `json:"if_none_match,omitempty"`
	Chunked     bool   `json:"chunked,omitempty"`
	Download    bool   `json:"download,omitempty"`
}

// FileReadRawNotModified is returned from Agent to Hub as a small text RPC response
// when all security checks succeed and If-None-Match matches the content SHA-256 ETag.
type FileReadRawNotModified struct {
	Path        string `json:"path"`
	MIMEType    string `json:"mime_type"`
	Size        int64  `json:"size"`
	ETag        string `json:"etag"`
	NotModified bool   `json:"not_modified"`
}

// RawFileFrameHeader is the UTF-8 JSON header embedded inside an HYB1 binary frame.
type RawFileFrameHeader struct {
	ID          string `json:"id"`
	Path        string `json:"path"`
	MIMEType    string `json:"mime_type"`
	Size        int64  `json:"size"`
	ETag        string `json:"etag"`
	ChunkIndex  int    `json:"chunk_index,omitempty"`
	TotalChunks int    `json:"total_chunks,omitempty"`
	Download    bool   `json:"download,omitempty"`
}

// IsAllowedRawBinaryMIME returns true iff mimeType is one of the 8 exact canonical
// safe binary media MIME types permitted for inline preview over GET /api/machines/{id}/files/raw.
// image/svg+xml, text/*, HTML, and unknown binary types are strictly excluded.
func IsAllowedRawBinaryMIME(mimeType string) bool {
	switch mimeType {
	case "image/png",
		"image/jpeg",
		"image/gif",
		"image/webp",
		"image/bmp",
		"image/x-icon",
		"image/avif",
		"application/pdf":
		return true
	default:
		return false
	}
}

// IsAllowedRawDownloadMIME returns true iff mimeType is permitted for explicit
// attachment downloads (`download=1`, forced Content-Disposition: attachment + nosniff).
// Active web document MIME types (HTML/SVG/JS) are never emitted; non-previewable
// files always use application/octet-stream.
func IsAllowedRawDownloadMIME(mimeType string) bool {
	return IsAllowedRawBinaryMIME(mimeType) || mimeType == "application/octet-stream"
}

func validateRawFileFrameBounds(hdr RawFileFrameHeader, bodyLen int) error {
	if bodyLen > MaxRawFilePayloadBytes {
		return fmt.Errorf("raw file payload exceeds %d byte limit", MaxRawFilePayloadBytes)
	}
	if hdr.TotalChunks < 0 {
		return fmt.Errorf("raw file total_chunks %d must be non-negative", hdr.TotalChunks)
	}
	if hdr.TotalChunks == 0 {
		// Single-frame mode (backward compatible with legacy Hub and Agent).
		if hdr.ChunkIndex != 0 {
			return fmt.Errorf("raw file single frame must have chunk_index 0, got %d", hdr.ChunkIndex)
		}
		if hdr.Size < 0 || int64(bodyLen) != hdr.Size {
			return fmt.Errorf("raw file body length %d does not match header size %d", bodyLen, hdr.Size)
		}
		return nil
	}
	// Chunked mode.
	if hdr.TotalChunks > MaxRawFileChunks {
		return fmt.Errorf("raw file total_chunks %d exceeds max %d", hdr.TotalChunks, MaxRawFileChunks)
	}
	if hdr.ChunkIndex < 0 || hdr.ChunkIndex >= hdr.TotalChunks {
		return fmt.Errorf("raw file chunk_index %d out of range [0, %d)", hdr.ChunkIndex, hdr.TotalChunks)
	}
	if hdr.Size <= 0 || hdr.Size > MaxRawFilePayloadBytes {
		return fmt.Errorf("raw file total size %d out of bounds (0, %d]", hdr.Size, MaxRawFilePayloadBytes)
	}
	if bodyLen <= 0 || int64(bodyLen) > hdr.Size {
		return fmt.Errorf("raw file chunk length %d out of bounds (0, %d]", bodyLen, hdr.Size)
	}
	if hdr.TotalChunks == 1 && int64(bodyLen) != hdr.Size {
		return fmt.Errorf("raw file single-chunk body length %d does not match declared size %d", bodyLen, hdr.Size)
	}
	return nil
}

// EncodeRawFileFrame encodes an HYB1 binary tunnel frame:
//
//	[4B "HYB1"] [4B headerLen uint32 BE] [headerLen bytes UTF-8 JSON] [raw file bytes]
func EncodeRawFileFrame(hdr RawFileFrameHeader, body []byte) ([]byte, error) {
	if strings.TrimSpace(hdr.ID) == "" {
		return nil, fmt.Errorf("raw file frame id is required")
	}
	if hdr.Download {
		if !IsAllowedRawDownloadMIME(hdr.MIMEType) {
			return nil, fmt.Errorf("disallowed raw download mime type %q", hdr.MIMEType)
		}
	} else if !IsAllowedRawBinaryMIME(hdr.MIMEType) {
		return nil, fmt.Errorf("disallowed raw binary mime type %q", hdr.MIMEType)
	}
	if err := validateRawFileFrameBounds(hdr, len(body)); err != nil {
		return nil, err
	}
	hdrBytes, err := json.Marshal(hdr)
	if err != nil {
		return nil, fmt.Errorf("marshal raw file frame header: %w", err)
	}
	if len(hdrBytes) == 0 || len(hdrBytes) > MaxRawFileHeaderBytes {
		return nil, fmt.Errorf("raw file frame header length %d out of range", len(hdrBytes))
	}

	out := make([]byte, 8+len(hdrBytes)+len(body))
	copy(out[:4], RawFileFrameMagic)
	binary.BigEndian.PutUint32(out[4:8], uint32(len(hdrBytes)))
	copy(out[8:8+len(hdrBytes)], hdrBytes)
	copy(out[8+len(hdrBytes):], body)
	return out, nil
}

// DecodeRawFileFrame validates an HYB1 binary tunnel frame and returns the parsed header
// alongside a zero-copy sub-slice referencing the raw file bytes inside raw.
func DecodeRawFileFrame(raw []byte) (RawFileFrameHeader, []byte, error) {
	if len(raw) < 8 {
		return RawFileFrameHeader{}, nil, fmt.Errorf("raw file frame too short")
	}
	if string(raw[:4]) != RawFileFrameMagic {
		return RawFileFrameHeader{}, nil, fmt.Errorf("invalid raw file frame magic")
	}
	headerLen := binary.BigEndian.Uint32(raw[4:8])
	if headerLen == 0 || headerLen > MaxRawFileHeaderBytes {
		return RawFileFrameHeader{}, nil, fmt.Errorf("raw file frame header length %d out of bounds", headerLen)
	}
	headerEnd := uint64(8) + uint64(headerLen)
	if headerEnd > uint64(len(raw)) {
		return RawFileFrameHeader{}, nil, fmt.Errorf("raw file frame truncated header")
	}

	var hdr RawFileFrameHeader
	if err := json.Unmarshal(raw[8:headerEnd], &hdr); err != nil {
		return RawFileFrameHeader{}, nil, fmt.Errorf("decode raw file frame header: %w", err)
	}
	if strings.TrimSpace(hdr.ID) == "" {
		return RawFileFrameHeader{}, nil, fmt.Errorf("raw file frame missing request id")
	}
	body := raw[headerEnd:]
	if err := validateRawFileFrameBounds(hdr, len(body)); err != nil {
		return RawFileFrameHeader{}, nil, err
	}
	return hdr, body, nil
}
