package protocol

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"strings"
)

const (
	// MediaStreamFrameMagic prefixes Agent -> Hub binary WebSocket frames carrying
	// streaming video range chunks (128 KiB each) with credit-based flow control.
	MediaStreamFrameMagic = "HYM1"

	// MaxMediaStreamHeaderBytes caps the JSON metadata header inside an HYM1 frame.
	MaxMediaStreamHeaderBytes = 16 << 10 // 16 KiB

	// MaxVideoFileReadBytes caps streaming read-only video files at 512 MiB.
	MaxVideoFileReadBytes = 512 << 20 // 512 MiB

	// MediaStreamChunkSize is the per-frame payload chunk size (128 KiB) for
	// streaming video over the shared Agent -> Hub WebSocket tunnel.
	MediaStreamChunkSize = 128 << 10 // 128 KiB

	// DefaultMediaRangeWindowBytes caps a single open-ended playback 206 window
	// (e.g. `Range: bytes=0-`) at 4 MiB so seeking is instant and the shared WSS
	// tunnel is never monopolized.
	DefaultMediaRangeWindowBytes = 4 << 20 // 4 MiB

	// MediaStreamInitialCredits bounds in-flight chunks per stream to 16 * 128 KiB = 2 MiB.
	MediaStreamInitialCredits = 16

	// MediaStreamAckBatch is the number of consumed chunks after which Hub grants
	// fresh flow-control credits to Agent (8 * 128 KiB = 1 MiB).
	MediaStreamAckBatch = 8

	// MaxMediaStreamChunks caps the maximum chunks in a single 512 MiB stream
	// (512 MiB / 128 KiB = 4096 chunks, plus headroom for partial trailing chunks).
	MaxMediaStreamChunks = 8192
)

// FileStreamRangeRequest is sent from Hub to Agent as an internal read-only RPC
// for GET/HEAD /api/machines/{id}/files/stream. It is never callable via /rpc.
type FileStreamRangeRequest struct {
	ProjectPath string `json:"project_path"`
	Path        string `json:"path"`
	RangeStart  int64  `json:"range_start,omitempty"`
	RangeEnd    int64  `json:"range_end,omitempty"`
	HasRange    bool   `json:"has_range,omitempty"`
	HasRangeEnd bool   `json:"has_range_end,omitempty"`
	HeadOnly    bool   `json:"head_only,omitempty"`
	Download    bool   `json:"download,omitempty"`
	InitCredits int    `json:"init_credits,omitempty"`
}

// FileStreamAckRequest grants additional chunk credits from Hub to Agent for an
// active HYM1 media stream.
type FileStreamAckRequest struct {
	StreamID string `json:"stream_id"`
	Grant    int    `json:"grant"`
}

// FileStreamCancelRequest asks Agent to immediately stop reading and close the
// file handle for an in-flight HYM1 media stream (e.g. client disconnect).
type FileStreamCancelRequest struct {
	StreamID string `json:"stream_id"`
}

// FileStreamHeadResponse is returned as a small text RPC response for HEAD
// requests or 416 Range Not Satisfiable metadata without streaming body chunks.
type FileStreamHeadResponse struct {
	Path       string `json:"path"`
	MIMEType   string `json:"mime_type"`
	TotalSize  int64  `json:"total_size"`
	RangeStart int64  `json:"range_start,omitempty"`
	RangeEnd   int64  `json:"range_end,omitempty"`
	ETag       string `json:"etag,omitempty"`
	StatusCode int    `json:"status_code"` // 200, 206, or 416
}

// MediaStreamFrameHeader is the UTF-8 JSON header embedded inside an HYM1 binary frame.
type MediaStreamFrameHeader struct {
	ID         string `json:"id"`
	Path       string `json:"path"`
	MIMEType   string `json:"mime_type"`
	TotalSize  int64  `json:"total_size"`
	RangeStart int64  `json:"range_start"`
	RangeEnd   int64  `json:"range_end"`
	ETag       string `json:"etag,omitempty"`
	StatusCode int    `json:"status_code"` // 200 or 206
	ChunkIndex int    `json:"chunk_index"`
	Final      bool   `json:"final,omitempty"`
}

// IsAllowedStreamVideoMIME returns true iff mimeType is one of the 3 canonical
// magic-byte-verified safe video container MIME types permitted over
// /api/machines/{id}/files/stream.
func IsAllowedStreamVideoMIME(mimeType string) bool {
	switch mimeType {
	case "video/mp4", "video/quicktime", "video/webm":
		return true
	default:
		return false
	}
}

func validateMediaStreamFrameBounds(hdr MediaStreamFrameHeader, bodyLen int) error {
	if strings.TrimSpace(hdr.ID) == "" {
		return fmt.Errorf("media stream frame id is required")
	}
	if !IsAllowedStreamVideoMIME(hdr.MIMEType) {
		return fmt.Errorf("disallowed media stream mime type %q", hdr.MIMEType)
	}
	if hdr.StatusCode != 200 && hdr.StatusCode != 206 {
		return fmt.Errorf("media stream invalid status_code %d", hdr.StatusCode)
	}
	if hdr.TotalSize <= 0 || hdr.TotalSize > MaxVideoFileReadBytes {
		return fmt.Errorf("media stream total_size %d out of bounds (0, %d]", hdr.TotalSize, MaxVideoFileReadBytes)
	}
	if hdr.RangeStart < 0 || hdr.RangeEnd < hdr.RangeStart || hdr.RangeEnd >= hdr.TotalSize {
		return fmt.Errorf("media stream invalid byte range [%d, %d] for total_size %d", hdr.RangeStart, hdr.RangeEnd, hdr.TotalSize)
	}
	if hdr.ChunkIndex < 0 || hdr.ChunkIndex >= MaxMediaStreamChunks {
		return fmt.Errorf("media stream chunk_index %d out of range [0, %d)", hdr.ChunkIndex, MaxMediaStreamChunks)
	}
	rangeLen := hdr.RangeEnd - hdr.RangeStart + 1
	if bodyLen <= 0 || bodyLen > MediaStreamChunkSize || int64(bodyLen) > rangeLen {
		return fmt.Errorf("media stream chunk length %d out of bounds (0, min(%d, %d)]", bodyLen, MediaStreamChunkSize, rangeLen)
	}
	return nil
}

// EncodeMediaStreamFrame encodes an HYM1 binary tunnel frame:
//
//	[4B "HYM1"] [4B headerLen uint32 BE] [headerLen bytes UTF-8 JSON] [chunk bytes]
func EncodeMediaStreamFrame(hdr MediaStreamFrameHeader, body []byte) ([]byte, error) {
	if err := validateMediaStreamFrameBounds(hdr, len(body)); err != nil {
		return nil, err
	}
	hdrBytes, err := json.Marshal(hdr)
	if err != nil {
		return nil, fmt.Errorf("marshal media stream frame header: %w", err)
	}
	if len(hdrBytes) == 0 || len(hdrBytes) > MaxMediaStreamHeaderBytes {
		return nil, fmt.Errorf("media stream frame header length %d out of range", len(hdrBytes))
	}

	out := make([]byte, 8+len(hdrBytes)+len(body))
	copy(out[:4], MediaStreamFrameMagic)
	binary.BigEndian.PutUint32(out[4:8], uint32(len(hdrBytes)))
	copy(out[8:8+len(hdrBytes)], hdrBytes)
	copy(out[8+len(hdrBytes):], body)
	return out, nil
}

// DecodeMediaStreamFrame validates an HYM1 binary tunnel frame and returns the
// parsed header alongside a zero-copy sub-slice referencing the chunk bytes in raw.
func DecodeMediaStreamFrame(raw []byte) (MediaStreamFrameHeader, []byte, error) {
	if len(raw) < 8 {
		return MediaStreamFrameHeader{}, nil, fmt.Errorf("media stream frame too short")
	}
	if string(raw[:4]) != MediaStreamFrameMagic {
		return MediaStreamFrameHeader{}, nil, fmt.Errorf("invalid media stream frame magic")
	}
	headerLen := binary.BigEndian.Uint32(raw[4:8])
	if headerLen == 0 || headerLen > MaxMediaStreamHeaderBytes {
		return MediaStreamFrameHeader{}, nil, fmt.Errorf("media stream frame header length %d out of bounds", headerLen)
	}
	headerEnd := uint64(8) + uint64(headerLen)
	if headerEnd > uint64(len(raw)) {
		return MediaStreamFrameHeader{}, nil, fmt.Errorf("media stream frame truncated header")
	}

	var hdr MediaStreamFrameHeader
	if err := json.Unmarshal(raw[8:headerEnd], &hdr); err != nil {
		return MediaStreamFrameHeader{}, nil, fmt.Errorf("decode media stream frame header: %w", err)
	}
	body := raw[headerEnd:]
	if err := validateMediaStreamFrameBounds(hdr, len(body)); err != nil {
		return MediaStreamFrameHeader{}, nil, err
	}
	return hdr, body, nil
}
