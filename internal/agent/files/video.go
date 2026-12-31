package files

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// OpenedVideoRange holds a validated, read-only video file positioned at RangeStart
// ready for low-memory chunked streaming. When StatusCode == 416 or HeadOnly is true,
// File is nil (already closed) and only metadata is populated.
type OpenedVideoRange struct {
	File       *os.File
	Path       string
	MIMEType   string
	TotalSize  int64
	RangeStart int64
	RangeEnd   int64
	StatusCode int // 200, 206, or 416
	ETag       string
}

// Close closes the underlying file handle if present.
func (o *OpenedVideoRange) Close() error {
	if o == nil || o.File == nil {
		return nil
	}
	err := o.File.Close()
	o.File = nil
	return err
}

// detectAllowedVideoMIME inspects leading magic bytes (never trusting file extensions)
// and returns the canonical MIME type for the 3 allowlisted safe video containers:
// video/mp4, video/quicktime, and video/webm.
func detectAllowedVideoMIME(probe []byte) (string, bool) {
	if isWebMHeader(probe) {
		return "video/webm", true
	}
	if mime, ok := detectISOBMFFVideoMIME(probe); ok {
		return mime, true
	}
	return "", false
}

// isWebMHeader parses the leading EBML Header element (0x1A 0x45 0xDF 0xA3)
// and strictly requires a child DocType element (ID 0x42 0x82) with VINT
// length 4 and exact lowercase payload "webm", preventing Matroska (.mkv) or
// arbitrary EBML containers with "webm" padding bytes from spoofing WebM.
func isWebMHeader(probe []byte) bool {
	if len(probe) < 8 {
		return false
	}
	if probe[0] != 0x1a || probe[1] != 0x45 || probe[2] != 0xdf || probe[3] != 0xa3 {
		return false
	}
	hdrSize, sizeWidth, unknownSize, ok := readEBMLVintSize(probe[4:])
	if !ok {
		return false
	}
	pos := 4 + sizeWidth
	headerEnd := len(probe)
	if !unknownSize {
		if hdrSize > uint64(len(probe)-pos) {
			headerEnd = len(probe)
		} else {
			headerEnd = pos + int(hdrSize)
		}
	}

	// Traverse direct child elements inside the EBML Header (bounded by headerEnd).
	for steps := 0; pos < headerEnd && steps < 64; steps++ {
		elemID, idWidth, idOK := readEBMLVintID(probe[pos:headerEnd])
		if !idOK {
			return false
		}
		pos += idWidth
		if pos >= headerEnd {
			return false
		}
		elemSize, elemSizeWidth, elemUnknown, szOK := readEBMLVintSize(probe[pos:headerEnd])
		if !szOK || elemUnknown {
			return false
		}
		pos += elemSizeWidth
		if elemSize > uint64(headerEnd-pos) {
			return false
		}
		dataEnd := pos + int(elemSize)
		if elemID == 0x4282 { // DocType
			return elemSize == 4 && bytes.Equal(probe[pos:dataEnd], []byte("webm"))
		}
		pos = dataEnd
	}
	return false
}

// readEBMLVintID reads a 1-4 byte EBML Element ID (preserving the VINT_MARKER bit).
func readEBMLVintID(b []byte) (id uint32, width int, ok bool) {
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false
	}
	first := b[0]
	lz := 0
	for mask := byte(0x80); mask != 0 && (first&mask) == 0; mask >>= 1 {
		lz++
	}
	width = lz + 1
	if width > 4 || width > len(b) {
		return 0, 0, false
	}
	for i := 0; i < width; i++ {
		id = (id << 8) | uint32(b[i])
	}
	return id, width, true
}

// readEBMLVintSize reads a 1-8 byte EBML VINT data size (stripping the VINT_MARKER bit).
func readEBMLVintSize(b []byte) (val uint64, width int, unknown bool, ok bool) {
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false, false
	}
	first := b[0]
	lz := 0
	for mask := byte(0x80); mask != 0 && (first&mask) == 0; mask >>= 1 {
		lz++
	}
	width = lz + 1
	if width > 8 || width > len(b) {
		return 0, 0, false, false
	}
	marker := byte(0x80 >> lz)
	val = uint64(first &^ marker)
	allOnes := uint64(marker - 1)
	for i := 1; i < width; i++ {
		val = (val << 8) | uint64(b[i])
		allOnes = (allOnes << 8) | 0xff
	}
	return val, width, val == allOnes, true
}

// detectISOBMFFVideoMIME inspects an ISO BMFF `ftyp` box and distinguishes
// QuickTime (`qt  `) vs allowlisted MP4 video brands while rejecting image-only
// ISO BMFF containers (AVIF/HEIC/MIF1).
func detectISOBMFFVideoMIME(probe []byte) (string, bool) {
	if len(probe) < 16 || !bytes.Equal(probe[4:8], []byte("ftyp")) {
		return "", false
	}
	boxSize := binary.BigEndian.Uint32(probe[0:4])
	end := len(probe)
	if boxSize == 1 {
		// 64-bit extended box size starts at offset 8; major brand moves to offset 16.
		// Standard MP4/MOV ftyp boxes are small (< 128 bytes) and never need 64-bit size.
		return "", false
	}
	if boxSize != 0 {
		if boxSize < 16 {
			return "", false
		}
		if uint64(boxSize) < uint64(end) {
			end = int(boxSize)
		}
	}

	major := probe[8:12]
	if isQuickTimeBrand(major) {
		return "video/quicktime", true
	}
	if isMP4VideoBrand(major) {
		return "video/mp4", true
	}
	// Allow compatible video brands only when the major brand is not an image-only container (AVIF/HEIC/MIF1).
	hasMP4 := false
	hasQT := false
	for off := 16; off+4 <= end; off += 4 {
		brand := probe[off : off+4]
		if isMP4VideoBrand(brand) {
			hasMP4 = true
		} else if isQuickTimeBrand(brand) {
			hasQT = true
		}
	}
	if hasMP4 && !isImageOnlyBMFFBrand(major) {
		return "video/mp4", true
	}
	if hasQT && !isImageOnlyBMFFBrand(major) {
		return "video/quicktime", true
	}
	return "", false
}

func isQuickTimeBrand(brand []byte) bool {
	return len(brand) == 4 && bytes.Equal(brand, []byte("qt  "))
}

func isImageOnlyBMFFBrand(brand []byte) bool {
	if len(brand) != 4 {
		return false
	}
	switch string(brand) {
	case "avif", "avis", "heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1":
		return true
	default:
		return false
	}
}

func isMP4VideoBrand(brand []byte) bool {
	if len(brand) != 4 {
		return false
	}
	switch string(brand) {
	case "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
		"mp41", "mp42", "mp71",
		"avc1", "hev1", "hvc1", "av01", "vp09",
		"M4V ", "m4v ", "M4VP",
		"dash", "msdh", "msix",
		"3gp4", "3gp5", "3gp6", "3g2a", "f4v ":
		return true
	default:
		return false
	}
}

// OpenVideoRange validates a read-only video file through the same zero-TOCTOU
// security chain as ReadMediaRaw, verifies its leading magic bytes against the
// 3 allowlisted video containers, enforces the 512 MiB cap, resolves the requested
// byte range (capping open-ended playback ranges to 4 MiB), and seeks the file
// handle to RangeStart without loading the file into memory.
func (s *Service) OpenVideoRange(
	projectPath, reqPath string,
	req protocol.FileStreamRangeRequest,
) (*OpenedVideoRange, *protocol.RPCError) {
	f, finfo, rel, _, rpcErr := s.openValidatedFile(projectPath, reqPath)
	if rpcErr != nil {
		return nil, rpcErr
	}

	size := finfo.Size()
	if size <= 0 {
		_ = f.Close()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrUnsupportedMedia,
			Message: "empty file is not a valid video",
		}
	}
	if size > protocol.MaxVideoFileReadBytes {
		_ = f.Close()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrPayloadTooLarge,
			Message: fmt.Sprintf("video exceeds %d MiB streaming limit", protocol.MaxVideoFileReadBytes>>20),
		}
	}

	probeBuf := make([]byte, mediaMagicProbeBytes)
	n, rerr := io.ReadFull(f, probeBuf)
	if rerr != nil && rerr != io.EOF && rerr != io.ErrUnexpectedEOF {
		_ = f.Close()
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: rerr.Error()}
	}
	probe := probeBuf[:n]
	mimeType, ok := detectAllowedVideoMIME(probe)
	if !ok || !protocol.IsAllowedStreamVideoMIME(mimeType) {
		_ = f.Close()
		return nil, &protocol.RPCError{
			Code:    protocol.ErrUnsupportedMedia,
			Message: "unsupported video format",
		}
	}

	relSlash := filepath.ToSlash(rel)
	etag := fmt.Sprintf(`W/"%x-%x"`, size, finfo.ModTime().UnixNano())

	statusCode, start, end := resolveVideoByteRange(size, req)
	if statusCode == http.StatusRequestedRangeNotSatisfiable || req.HeadOnly {
		_ = f.Close()
		return &OpenedVideoRange{
			Path:       relSlash,
			MIMEType:   mimeType,
			TotalSize:  size,
			RangeStart: start,
			RangeEnd:   end,
			StatusCode: statusCode,
			ETag:       etag,
		}, nil
	}

	if _, err := f.Seek(start, io.SeekStart); err != nil {
		_ = f.Close()
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	return &OpenedVideoRange{
		File:       f,
		Path:       relSlash,
		MIMEType:   mimeType,
		TotalSize:  size,
		RangeStart: start,
		RangeEnd:   end,
		StatusCode: statusCode,
		ETag:       etag,
	}, nil
}

func resolveVideoByteRange(size int64, req protocol.FileStreamRangeRequest) (statusCode int, start int64, end int64) {
	if !req.HasRange {
		return http.StatusOK, 0, size - 1
	}

	// Suffix-byte-range: `bytes=-N` is encoded as RangeStart < 0, HasRangeEnd == true, RangeEnd == N.
	if req.RangeStart < 0 {
		if !req.HasRangeEnd || req.RangeEnd <= 0 {
			return http.StatusRequestedRangeNotSatisfiable, 0, 0
		}
		suffixLen := req.RangeEnd
		if suffixLen >= size {
			start = 0
		} else {
			start = size - suffixLen
		}
		end = size - 1
		if !req.Download {
			maxEnd := start + protocol.DefaultMediaRangeWindowBytes - 1
			if end > maxEnd {
				end = maxEnd
			}
		}
		return http.StatusPartialContent, start, end
	}

	start = req.RangeStart
	if start >= size {
		return http.StatusRequestedRangeNotSatisfiable, 0, 0
	}

	if req.HasRangeEnd {
		if req.RangeEnd < start {
			return http.StatusRequestedRangeNotSatisfiable, 0, 0
		}
		end = req.RangeEnd
		if end >= size {
			end = size - 1
		}
		if !req.Download {
			maxEnd := start + protocol.DefaultMediaRangeWindowBytes - 1
			if end > maxEnd {
				end = maxEnd
			}
		}
		return http.StatusPartialContent, start, end
	}

	// Open-ended range `bytes=start-`: cap playback windows at 4 MiB, allow full stream for download.
	end = size - 1
	if !req.Download {
		maxEnd := start + protocol.DefaultMediaRangeWindowBytes - 1
		if end > maxEnd {
			end = maxEnd
		}
	}
	return http.StatusPartialContent, start, end
}
