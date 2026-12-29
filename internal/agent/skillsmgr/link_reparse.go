package skillsmgr

import (
	"encoding/binary"
	"fmt"
	"path/filepath"
	"strings"
	"unicode/utf16"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const (
	winReparseTagMountPoint  uint32 = 0xA0000003 // IO_REPARSE_TAG_MOUNT_POINT
	winReparseTagSymlink     uint32 = 0xA000000C // IO_REPARSE_TAG_SYMLINK
	winSymlinkFlagRelative   uint32 = 0x00000001 // SYMLINK_FLAG_RELATIVE
	winMaxReparseBufferBytes        = 16384      // MAXIMUM_REPARSE_DATA_BUFFER_SIZE
)

// encodeMountPointReparseBuffer builds a Win32 REPARSE_DATA_BUFFER for an NTFS
// directory junction (IO_REPARSE_TAG_MOUNT_POINT) pointing to \??\<absTarget>.
// Rejects non-local, UNC, device, ADS, or otherwise unsafe Windows paths.
func encodeMountPointReparseBuffer(absTarget string) ([]byte, error) {
	if err := fssec.ValidateWindowsPathSyntax(absTarget); err != nil {
		return nil, fmt.Errorf("unsafe junction target %q: %w", absTarget, err)
	}
	cleanTarget := strings.ReplaceAll(absTarget, "/", `\`)
	subName := `\??\` + cleanTarget
	printName := cleanTarget

	subU16 := utf16.Encode([]rune(subName))
	printU16 := utf16.Encode([]rune(printName))

	subBytes := len(subU16) * 2
	printBytes := len(printU16) * 2
	// MountPointReparseBuffer header (8 bytes) + sub + NUL + print + NUL
	dataLen := 8 + subBytes + 2 + printBytes + 2
	totalLen := 8 + dataLen
	if totalLen > winMaxReparseBufferBytes {
		return nil, fmt.Errorf("junction target path too long (%d bytes)", totalLen)
	}

	buf := make([]byte, totalLen)
	binary.LittleEndian.PutUint32(buf[0:4], winReparseTagMountPoint)
	binary.LittleEndian.PutUint16(buf[4:6], uint16(dataLen))
	binary.LittleEndian.PutUint16(buf[6:8], 0) // Reserved

	binary.LittleEndian.PutUint16(buf[8:10], 0)                   // SubstituteNameOffset
	binary.LittleEndian.PutUint16(buf[10:12], uint16(subBytes))   // SubstituteNameLength
	binary.LittleEndian.PutUint16(buf[12:14], uint16(subBytes+2)) // PrintNameOffset
	binary.LittleEndian.PutUint16(buf[14:16], uint16(printBytes)) // PrintNameLength

	off := 16
	for _, r := range subU16 {
		binary.LittleEndian.PutUint16(buf[off:off+2], r)
		off += 2
	}
	off += 2 // NUL terminator (zero-initialized)
	for _, r := range printU16 {
		binary.LittleEndian.PutUint16(buf[off:off+2], r)
		off += 2
	}
	return buf, nil
}

// decodeReparseTarget parses a Win32 REPARSE_DATA_BUFFER returned by
// FSCTL_GET_REPARSE_POINT for either IO_REPARSE_TAG_MOUNT_POINT (NTFS Junction)
// or IO_REPARSE_TAG_SYMLINK, returning the sanitized target path and whether it
// is a relative symlink. Rejects UNC, Volume GUIDs, device paths, and unknown tags.
func decodeReparseTarget(buf []byte) (target string, isRelative bool, err error) {
	if len(buf) < 16 {
		return "", false, fmt.Errorf("truncated reparse buffer (%d bytes)", len(buf))
	}
	tag := binary.LittleEndian.Uint32(buf[0:4])
	dataLen := int(binary.LittleEndian.Uint16(buf[4:6]))
	if 8+dataLen > len(buf) {
		return "", false, fmt.Errorf("invalid reparse data length %d > %d", 8+dataLen, len(buf))
	}
	end := 8 + dataLen

	var pathBufStart int
	switch tag {
	case winReparseTagMountPoint:
		if end < 16 {
			return "", false, fmt.Errorf("truncated mount point reparse buffer")
		}
		pathBufStart = 16
	case winReparseTagSymlink:
		if end < 20 {
			return "", false, fmt.Errorf("truncated symlink reparse buffer")
		}
		flags := binary.LittleEndian.Uint32(buf[16:20])
		isRelative = (flags & winSymlinkFlagRelative) != 0
		pathBufStart = 20
	default:
		return "", false, fmt.Errorf("unsupported Windows reparse tag 0x%08x", tag)
	}

	subOff := int(binary.LittleEndian.Uint16(buf[8:10]))
	subLen := int(binary.LittleEndian.Uint16(buf[10:12]))
	if subLen == 0 || subLen%2 != 0 || subOff%2 != 0 {
		return "", false, fmt.Errorf("invalid reparse substitute name bounds (off=%d len=%d)", subOff, subLen)
	}
	start := pathBufStart + subOff
	if start+subLen > end {
		return "", false, fmt.Errorf("reparse substitute name exceeds buffer bounds")
	}

	u16 := make([]uint16, subLen/2)
	for i := range u16 {
		u16[i] = binary.LittleEndian.Uint16(buf[start+i*2 : start+i*2+2])
	}
	raw := string(utf16.Decode(u16))
	norm, err := normalizeWindowsReparseTarget(raw, isRelative)
	if err != nil {
		return "", false, err
	}
	return norm, isRelative, nil
}

// normalizeWindowsReparseTarget strips ONLY local Win32 drive prefixes (\??\X:\...
// or \\?\X:\...) while strictly rejecting UNC (\??\UNC\, \\?\UNC\, \\, //, \/, /\),
// Volume GUIDs, device paths, ADS, and control characters.
func normalizeWindowsReparseTarget(raw string, isRelative bool) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("%w: empty link target", fssec.ErrUnsafeWindowsPath)
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", fmt.Errorf("%w: control character in link target", fssec.ErrUnsafeWindowsPath)
		}
	}
	s := raw
	if isRelative {
		if s[0] == '\\' || s[0] == '/' || strings.ContainsRune(s, ':') {
			return "", fmt.Errorf("%w: unsafe relative symlink target %q", fssec.ErrUnsafeWindowsPath, raw)
		}
		for _, seg := range strings.FieldsFunc(s, func(r rune) bool { return r == '\\' || r == '/' }) {
			if seg == "" || seg == "." || seg == ".." {
				continue
			}
			if fssec.HasTrailingDotOrSpace(seg) || fssec.IsWindowsReservedDeviceName(seg) {
				return "", fmt.Errorf("%w: forbidden Windows segment %q in relative link target", fssec.ErrUnsafeWindowsPath, seg)
			}
		}
		return strings.ReplaceAll(s, "/", `\`), nil
	}

	if strings.HasPrefix(s, `\??\`) || strings.HasPrefix(s, `\\?\`) {
		rest := s[4:]
		if len(rest) >= 3 && isASCIIAlpha(rest[0]) && rest[1] == ':' && (rest[2] == '\\' || rest[2] == '/') {
			s = rest
		} else {
			return "", fmt.Errorf("%w: non-drive Win32 reparse prefix %q forbidden", fssec.ErrUnsafeWindowsPath, raw)
		}
	}
	if err := fssec.ValidateWindowsPathSyntax(s); err != nil {
		return "", err
	}
	return strings.ReplaceAll(s, "/", `\`), nil
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

// cleanWindowsAbsPath strictly validates a Windows drive-rooted absolute path
// (^[A-Za-z]:[\\/], no control chars, no NTFS ADS ':' after drive prefix) and
// returns its lowercased canonical backslash form with '.', '..', and redundant
// separators folded (clamped at drive root).
func cleanWindowsAbsPath(raw string) (string, bool) {
	if len(raw) < 3 || !isASCIIAlpha(raw[0]) || raw[1] != ':' || (raw[2] != '\\' && raw[2] != '/') {
		return "", false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < 0x20 || raw[i] == 0x7f {
			return "", false
		}
	}
	rest := raw[2:]
	if strings.ContainsRune(rest, ':') {
		return "", false
	}
	drive := strings.ToLower(raw[:2])
	var stack []string
	for _, seg := range strings.FieldsFunc(rest, func(r rune) bool { return r == '\\' || r == '/' }) {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
			continue
		}
		stack = append(stack, strings.ToLower(seg))
	}
	if len(stack) == 0 {
		return drive + `\`, true
	}
	return drive + `\` + strings.Join(stack, `\`), true
}

func pathKeyForOS(p, goos string) string {
	if p == "" {
		return ""
	}
	if goos == "windows" {
		if clean, ok := cleanWindowsAbsPath(p); ok {
			return clean
		}
		return strings.ToLower(strings.ReplaceAll(p, "/", `\`))
	}
	return p
}

func samePathForOS(a, b, goos string) bool {
	if a == "" || b == "" {
		return false
	}
	if goos == "windows" {
		ca, oka := cleanWindowsAbsPath(a)
		cb, okb := cleanWindowsAbsPath(b)
		if !oka || !okb {
			return false
		}
		return ca == cb
	}
	return a == b
}

func isPathWithinForOS(base, target, goos string) bool {
	if base == "" || target == "" {
		return false
	}
	if goos == "windows" {
		lb, okb := cleanWindowsAbsPath(base)
		lt, okt := cleanWindowsAbsPath(target)
		if !okb || !okt {
			return false
		}
		if lb[:2] != lt[:2] {
			return false
		}
		if lt == lb {
			return true
		}
		if strings.HasSuffix(lb, `\`) {
			return strings.HasPrefix(lt, lb)
		}
		return strings.HasPrefix(lt, lb+`\`)
	}
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}
