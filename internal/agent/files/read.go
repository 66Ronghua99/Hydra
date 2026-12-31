package files

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// RawMediaResult holds a validated allowlisted binary media file (or 304 metadata)
// for zero-Base64 streaming over GET /api/machines/{id}/files/raw.
type RawMediaResult struct {
	Path        string
	MIMEType    string
	Size        int64
	ETag        string
	NotModified bool
	Data        []byte
}

// openValidatedFile enforces the single-source read-only security chain shared by
// ReadFile and ReadMediaRaw: resolveSafePath -> policy.IsSecretTarget -> openFileStepByStep
// (zero-TOCTOU *os.Root + O_NOFOLLOW) -> regular file check.
func (s *Service) openValidatedFile(projectPath, reqPath string) (*os.File, os.FileInfo, string, bool, *protocol.RPCError) {
	if strings.TrimSpace(reqPath) == "" {
		return nil, nil, "", false, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "file path is required"}
	}
	projReal, fileReal, rpcErr := s.resolveSafePath(projectPath, reqPath)
	if rpcErr != nil {
		return nil, nil, "", false, rpcErr
	}
	workroomRoot, _ := s.resolveWorkroomRoot(projReal)
	if s.activePolicy().IsSecretTarget(projectPath, projReal, reqPath, fileReal, workroomRoot) {
		return nil, nil, "", false, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "reading secret files is blocked"}
	}

	isSymlink := detectRequestedSymlink(projectPath, projReal, reqPath)

	rel, err := filepath.Rel(projReal, fileReal)
	if err != nil {
		return nil, nil, "", false, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if rel == "." || rel == "" {
		return nil, nil, "", false, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot read directory as file"}
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, nil, "", false, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
	}

	f, rpcErr := openFileStepByStep(projReal, rel)
	if rpcErr != nil {
		return nil, nil, "", false, rpcErr
	}

	finfo, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, "", false, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if finfo.IsDir() {
		_ = f.Close()
		return nil, nil, "", false, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot read directory as file"}
	}
	if !finfo.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, "", false, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot read non-regular file"}
	}

	return f, finfo, rel, isSymlink, nil
}

func detectRequestedSymlink(projectPath, projReal, reqPath string) bool {
	var relReq string
	if filepath.IsAbs(reqPath) {
		cleanReq := filepath.Clean(reqPath)
		if r, err := filepath.Rel(projReal, cleanReq); err == nil && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) {
			relReq = r
		} else if absProj, err := filepath.Abs(projectPath); err == nil {
			if r, err := filepath.Rel(filepath.Clean(absProj), cleanReq); err == nil && r != ".." && !strings.HasPrefix(r, ".."+string(filepath.Separator)) {
				relReq = r
			}
		}
	} else {
		relReq = filepath.Clean(reqPath)
	}
	if relReq == "" || relReq == "." || relReq == ".." || strings.HasPrefix(relReq, ".."+string(filepath.Separator)) {
		return false
	}
	cur := projReal
	for _, seg := range strings.Split(filepath.ToSlash(relReq), "/") {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		if info, err := os.Lstat(cur); err == nil && fssec.IsReparseOrSymlink(info) {
			return true
		}
	}
	return false
}

func (s *Service) ReadFile(projectPath, reqPath string) (*protocol.FileContentResponse, *protocol.RPCError) {
	resp, _, rpcErr := s.ReadFileWithMeta(projectPath, reqPath)
	return resp, rpcErr
}

// ReadFileWithMeta reads a validated project file and additionally reports whether
// the requested path traversed a controlled in-project symlink (isSymlink).
func (s *Service) ReadFileWithMeta(projectPath, reqPath string) (*protocol.FileContentResponse, bool, *protocol.RPCError) {
	f, finfo, rel, isSymlink, rpcErr := s.openValidatedFile(projectPath, reqPath)
	if rpcErr != nil {
		return nil, false, rpcErr
	}
	defer f.Close()

	probe := make([]byte, mediaMagicProbeBytes)
	n, err := io.ReadFull(f, probe)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, false, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	probe = probe[:n]

	if mimeType, ok := detectAllowedBinaryMIME(probe, rel); ok {
		allBytes, binErr := readBoundedBinaryLimit(f, finfo, probe, MaxInlineBinaryReadBytes, "binary preview exceeds 10 MiB inline limit")
		if binErr != nil {
			if binErr.Code == protocol.ErrPayloadTooLarge {
				return nil, false, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: binErr.Message}
			}
			return nil, false, binErr
		}
		return &protocol.FileContentResponse{
			Path:      filepath.ToSlash(rel),
			Content:   base64.StdEncoding.EncodeToString(allBytes),
			Encoding:  "base64",
			MIMEType:  mimeType,
			Truncated: false,
			Size:      int64(len(allBytes)),
		}, isSymlink, nil
	}

	restLimit := int64(MaxFileReadBytes) - int64(len(probe)) + 1
	rest, err := io.ReadAll(io.LimitReader(f, restLimit))
	if err != nil {
		return nil, false, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	raw := make([]byte, 0, len(probe)+len(rest))
	raw = append(raw, probe...)
	raw = append(raw, rest...)

	truncated := len(raw) > MaxFileReadBytes
	if truncated {
		raw = trimIncompleteTrailingUTF8(raw[:MaxFileReadBytes])
	}

	if bytes.IndexByte(raw, 0) >= 0 || !utf8.Valid(raw) {
		return nil, false, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "binary files are not supported in read-only viewer"}
	}

	var mimeType string
	if isSVGContent(rel, raw) {
		mimeType = "image/svg+xml"
	}

	var contentSHA string
	if !truncated {
		sum := sha256.Sum256(raw)
		contentSHA = hex.EncodeToString(sum[:])
	}

	return &protocol.FileContentResponse{
		Path:      filepath.ToSlash(rel),
		Content:   string(raw),
		MIMEType:  mimeType,
		Truncated: truncated,
		Size:      finfo.Size(),
		SHA256:    contentSHA,
	}, isSymlink, nil
}

// ReadMediaRaw validates a read-only allowlisted binary media file (8 magic-verified
// formats only; SVG/HTML/text/unknown binaries are strictly rejected with ERR_UNSUPPORTED_MEDIA),
// enforces the 64 MiB LimitReader cap (ERR_PAYLOAD_TOO_LARGE), computes a pure anonymous
// content SHA-256 strong ETag ("sha256:<64hex>"), and evaluates If-None-Match ONLY after
// all security and content checks succeed.
func (s *Service) ReadMediaRaw(projectPath, reqPath, ifNoneMatch string) (*RawMediaResult, *protocol.RPCError) {
	return s.ReadFileRaw(projectPath, reqPath, ifNoneMatch, false)
}

// ReadFileRaw serves either strict allowlisted inline binary media (download=false)
// or safe attachment downloads of any non-secret regular project file up to 64 MiB
// (download=true, always returning an allowlisted preview MIME or application/octet-stream).
func (s *Service) ReadFileRaw(projectPath, reqPath, ifNoneMatch string, download bool) (*RawMediaResult, *protocol.RPCError) {
	if len(ifNoneMatch) > protocol.MaxIfNoneMatchBytes {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "If-None-Match header too large"}
	}

	f, finfo, rel, _, rpcErr := s.openValidatedFile(projectPath, reqPath)
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer f.Close()

	probe := make([]byte, mediaMagicProbeBytes)
	n, err := io.ReadFull(f, probe)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	probe = probe[:n]

	mimeType, ok := detectAllowedBinaryMIME(probe, rel)
	if !ok || !protocol.IsAllowedRawBinaryMIME(mimeType) {
		if !download {
			return nil, &protocol.RPCError{Code: protocol.ErrUnsupportedMedia, Message: "file is not an allowlisted binary media"}
		}
		mimeType = "application/octet-stream"
	}

	allBytes, binErr := readBoundedBinaryLimit(f, finfo, probe, MaxBinaryFileReadBytes, "raw file exceeds 64 MiB limit")
	if binErr != nil {
		return nil, binErr
	}

	sum := sha256.Sum256(allBytes)
	etag := `"sha256:` + hex.EncodeToString(sum[:]) + `"`
	relSlash := filepath.ToSlash(rel)

	if matchesIfNoneMatch(ifNoneMatch, etag) {
		return &RawMediaResult{
			Path:        relSlash,
			MIMEType:    mimeType,
			Size:        int64(len(allBytes)),
			ETag:        etag,
			NotModified: true,
		}, nil
	}

	return &RawMediaResult{
		Path:     relSlash,
		MIMEType: mimeType,
		Size:     int64(len(allBytes)),
		ETag:     etag,
		Data:     allBytes,
	}, nil
}

func readBoundedBinaryLimit(f *os.File, finfo os.FileInfo, probe []byte, maxBytes int, tooLargeMsg string) ([]byte, *protocol.RPCError) {
	if finfo.Size() > int64(maxBytes) {
		return nil, &protocol.RPCError{Code: protocol.ErrPayloadTooLarge, Message: tooLargeMsg}
	}
	initCap := int(finfo.Size())
	if initCap < len(probe) {
		initCap = len(probe)
	}
	if initCap > maxBytes+1 {
		initCap = maxBytes + 1
	}
	buf := bytes.NewBuffer(make([]byte, 0, initCap))
	buf.Write(probe)
	restLimit := int64(maxBytes) - int64(len(probe)) + 1
	if _, err := buf.ReadFrom(io.LimitReader(f, restLimit)); err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if buf.Len() > maxBytes {
		return nil, &protocol.RPCError{Code: protocol.ErrPayloadTooLarge, Message: tooLargeMsg}
	}
	return buf.Bytes(), nil
}

// matchesIfNoneMatch checks whether rawHeader matches targetETag using RFC 9110 weak
// comparison (stripping optional W/ prefix) while unconditionally rejecting wildcard "*"
// to prevent file-existence oracle attacks.
func matchesIfNoneMatch(rawHeader, targetETag string) bool {
	if len(rawHeader) == 0 || len(rawHeader) > protocol.MaxIfNoneMatchBytes || targetETag == "" {
		return false
	}
	s := strings.TrimSpace(rawHeader)
	if s == "" {
		return false
	}
	for s != "" {
		s = strings.TrimLeft(s, " \t,")
		if s == "" {
			break
		}
		// Unconditionally reject wildcard "*" anywhere in If-None-Match.
		if s[0] == '*' {
			return false
		}
		var tok string
		if strings.HasPrefix(s, `W/"`) || s[0] == '"' {
			startQuote := strings.IndexByte(s, '"')
			endRel := strings.IndexByte(s[startQuote+1:], '"')
			if endRel < 0 {
				return false
			}
			end := startQuote + 1 + endRel + 1
			tok = s[:end]
			s = s[end:]
			s = strings.TrimLeft(s, " \t")
			if s != "" && s[0] != ',' {
				return false
			}
		} else {
			if idx := strings.IndexByte(s, ','); idx >= 0 {
				tok = strings.TrimSpace(s[:idx])
				s = s[idx+1:]
			} else {
				tok = strings.TrimSpace(s)
				s = ""
			}
			if tok == "*" {
				return false
			}
		}
		norm := strings.TrimPrefix(tok, "W/")
		if norm == targetETag {
			// Continue scanning remaining tokens to ensure no wildcard "*" is smuggled later.
			if strings.Contains(s, "*") {
				return false
			}
			return true
		}
	}
	return false
}

// ResolveContextFile validates a project file through all read-only security guards
// and prepares it for prompt context injection: embedding text up to maxEmbedBytes
// (or explicit line slices up to maxEmbedBytes), and downgrading larger text files
// to lightweight path references ("link"). Binary and secret files are always rejected.
func (s *Service) ResolveContextFile(projectPath, relPath string, startLine, endLine int, maxEmbedBytes int) (*ContextFile, *protocol.RPCError) {
	relPath = strings.TrimSpace(relPath)
	if relPath == "" || relPath == "." {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "file path is required"}
	}
	if startLine < 0 || endLine < 0 {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "line numbers must be positive"}
	}
	if startLine == 0 && endLine > 0 {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "start_line is required when end_line is set"}
	}
	if startLine > 0 && endLine > 0 && endLine < startLine {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "end_line must be >= start_line"}
	}
	if maxEmbedBytes > MaxFileReadBytes {
		maxEmbedBytes = MaxFileReadBytes
	}

	projReal, fileReal, rpcErr := s.resolveSafePath(projectPath, relPath)
	if rpcErr != nil {
		return nil, rpcErr
	}
	workroomRoot, _ := s.resolveWorkroomRoot(projReal)
	if s.activePolicy().IsSecretTarget(projectPath, projReal, relPath, fileReal, workroomRoot) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing secret files is blocked"}
	}
	rel, err := filepath.Rel(projReal, fileReal)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
	}

	f, rpcErr := openFileStepByStep(projReal, rel)
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if finfo.IsDir() {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot attach directory as file context"}
	}
	if !finfo.Mode().IsRegular() {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot attach non-regular file"}
	}

	relSlash := filepath.ToSlash(rel)
	mimeType := detectTextMIME(relSlash)
	baseURI := buildFileURI(fileReal)

	buildURI := func(sLine, eLine int) string {
		if sLine <= 0 {
			return baseURI
		}
		if eLine > sLine {
			return fmt.Sprintf("%s#L%d-L%d", baseURI, sLine, eLine)
		}
		return fmt.Sprintf("%s#L%d", baseURI, sLine)
	}

	probeNonBinary := func() *protocol.RPCError {
		probe, rerr := io.ReadAll(io.LimitReader(f, binaryProbeBytes))
		if rerr != nil {
			return &protocol.RPCError{Code: protocol.ErrInternal, Message: rerr.Error()}
		}
		if int64(len(probe)) < finfo.Size() {
			probe = trimIncompleteTrailingUTF8(probe)
		}
		if bytes.IndexByte(probe, 0) >= 0 || !utf8.Valid(probe) {
			return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "binary files cannot be attached as text context; upload images using the image button"}
		}
		return nil
	}

	if maxEmbedBytes <= 0 {
		if bErr := probeNonBinary(); bErr != nil {
			return nil, bErr
		}
		effEnd := endLine
		if startLine > 0 && effEnd == 0 {
			effEnd = startLine
		}
		return &ContextFile{
			RelPath:   relSlash,
			AbsPath:   fileReal,
			URI:       buildURI(startLine, effEnd),
			MIMEType:  mimeType,
			StartLine: startLine,
			EndLine:   effEnd,
			Mode:      "link",
			SizeBytes: finfo.Size(),
		}, nil
	}

	if startLine > 0 {
		raw, rerr := io.ReadAll(io.LimitReader(f, MaxFileReadBytes+1))
		if rerr != nil {
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: rerr.Error()}
		}
		truncated := len(raw) > MaxFileReadBytes
		if truncated {
			raw = trimIncompleteTrailingUTF8(raw[:MaxFileReadBytes])
		}
		if bytes.IndexByte(raw, 0) >= 0 || !utf8.Valid(raw) {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "binary files cannot be attached as text context; upload images using the image button"}
		}
		lines := strings.Split(string(raw), "\n")
		effEnd := endLine
		if effEnd == 0 {
			effEnd = startLine
		}
		if startLine > len(lines) {
			if truncated {
				return &ContextFile{
					RelPath:   relSlash,
					AbsPath:   fileReal,
					URI:       buildURI(startLine, effEnd),
					MIMEType:  mimeType,
					StartLine: startLine,
					EndLine:   effEnd,
					Mode:      "link",
					SizeBytes: finfo.Size(),
				}, nil
			}
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("start_line %d exceeds file line count (%d)", startLine, len(lines))}
		}
		if truncated && effEnd >= len(lines) {
			return &ContextFile{
				RelPath:   relSlash,
				AbsPath:   fileReal,
				URI:       buildURI(startLine, effEnd),
				MIMEType:  mimeType,
				StartLine: startLine,
				EndLine:   effEnd,
				Mode:      "link",
				SizeBytes: finfo.Size(),
			}, nil
		}
		if effEnd > len(lines) {
			effEnd = len(lines)
		}
		snippet := strings.Join(lines[startLine-1:effEnd], "\n")
		if len(snippet) > maxEmbedBytes {
			return &ContextFile{
				RelPath:   relSlash,
				AbsPath:   fileReal,
				URI:       buildURI(startLine, effEnd),
				MIMEType:  mimeType,
				StartLine: startLine,
				EndLine:   effEnd,
				Mode:      "link",
				SizeBytes: finfo.Size(),
			}, nil
		}
		return &ContextFile{
			RelPath:   relSlash,
			AbsPath:   fileReal,
			URI:       buildURI(startLine, effEnd),
			MIMEType:  mimeType,
			StartLine: startLine,
			EndLine:   effEnd,
			Mode:      "embedded",
			Content:   snippet,
			SizeBytes: finfo.Size(),
		}, nil
	}

	if finfo.Size() > int64(maxEmbedBytes) {
		if bErr := probeNonBinary(); bErr != nil {
			return nil, bErr
		}
		return &ContextFile{
			RelPath:   relSlash,
			AbsPath:   fileReal,
			URI:       baseURI,
			MIMEType:  mimeType,
			Mode:      "link",
			SizeBytes: finfo.Size(),
		}, nil
	}

	raw, rerr := io.ReadAll(io.LimitReader(f, int64(maxEmbedBytes)+1))
	if rerr != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: rerr.Error()}
	}
	if len(raw) > maxEmbedBytes {
		prefix := trimIncompleteTrailingUTF8(raw[:min(len(raw), binaryProbeBytes)])
		if bytes.IndexByte(prefix, 0) >= 0 || !utf8.Valid(prefix) {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "binary files cannot be attached as text context; upload images using the image button"}
		}
		return &ContextFile{
			RelPath:   relSlash,
			AbsPath:   fileReal,
			URI:       baseURI,
			MIMEType:  mimeType,
			Mode:      "link",
			SizeBytes: finfo.Size(),
		}, nil
	}
	if bytes.IndexByte(raw, 0) >= 0 || !utf8.Valid(raw) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "binary files cannot be attached as text context; upload images using the image button"}
	}
	return &ContextFile{
		RelPath:   relSlash,
		AbsPath:   fileReal,
		URI:       baseURI,
		MIMEType:  mimeType,
		Mode:      "embedded",
		Content:   string(raw),
		SizeBytes: finfo.Size(),
	}, nil
}

func detectTextMIME(relPath string) string {
	switch strings.ToLower(filepath.Ext(relPath)) {
	case ".md", ".markdown":
		return "text/markdown"
	case ".json":
		return "application/json"
	case ".yaml", ".yml":
		return "text/yaml"
	case ".toml":
		return "application/toml"
	case ".html", ".htm":
		return "text/html"
	case ".css":
		return "text/css"
	case ".xml", ".svg":
		return "application/xml"
	case ".js", ".mjs", ".cjs":
		return "text/javascript"
	case ".ts", ".tsx":
		return "text/typescript"
	case ".go":
		return "text/x-go"
	case ".py":
		return "text/x-python"
	case ".rs":
		return "text/x-rust"
	case ".sh", ".bash", ".zsh":
		return "text/x-shellscript"
	case ".sql":
		return "text/x-sql"
	default:
		return "text/plain"
	}
}

// trimIncompleteTrailingUTF8 strips an incomplete multi-byte UTF-8 rune cut off
// at a fixed byte truncation boundary, while leaving genuinely invalid UTF-8
// byte sequences intact so binary detection still rejects them.
func trimIncompleteTrailingUTF8(b []byte) []byte {
	n := len(b)
	for i := 1; i <= n && i < utf8.UTFMax; i++ {
		if utf8.RuneStart(b[n-i]) {
			if !utf8.FullRune(b[n-i:]) {
				return b[:n-i]
			}
			return b
		}
	}
	return b
}
