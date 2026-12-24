package fssec

import (
	"errors"
	"fmt"
	"runtime"
	"strings"
	"unicode"
)

// ErrUnsafeWindowsPath indicates a path violates Windows zero-syscall syntactic
// safety rules (UNC/device namespace, ADS, reserved device name, trailing dot/space,
// control characters, drive-relative form, or drive root).
var ErrUnsafeWindowsPath = errors.New("unsafe windows path")

var windowsReservedDeviceNames = map[string]struct{}{
	"CON":    {},
	"PRN":    {},
	"AUX":    {},
	"NUL":    {},
	"CONIN$": {},
	"CONOUT$": {},
	"COM1":   {},
	"COM2":   {},
	"COM3":   {},
	"COM4":   {},
	"COM5":   {},
	"COM6":   {},
	"COM7":   {},
	"COM8":   {},
	"COM9":   {},
	"COM¹":   {},
	"COM²":   {},
	"COM³":   {},
	"LPT1":   {},
	"LPT2":   {},
	"LPT3":   {},
	"LPT4":   {},
	"LPT5":   {},
	"LPT6":   {},
	"LPT7":   {},
	"LPT8":   {},
	"LPT9":   {},
	"LPT¹":   {},
	"LPT²":   {},
	"LPT³":   {},
}

// ValidateHostPathSyntax runs zero-syscall syntactic path validation appropriate
// for the current OS. On Windows it enforces ValidateWindowsPathSyntax; on Unix
// it rejects empty paths and NUL/control characters.
func ValidateHostPathSyntax(raw string) error {
	if runtime.GOOS == "windows" {
		return ValidateWindowsPathSyntax(raw)
	}
	if strings.TrimSpace(raw) == "" {
		return fmt.Errorf("%w: path is empty", ErrUnsafeWindowsPath)
	}
	if hasControlChar(raw) {
		return fmt.Errorf("%w: path contains control characters", ErrUnsafeWindowsPath)
	}
	return nil
}

// ValidateWindowsPathSyntax enforces fail-closed zero-syscall validation of an
// absolute Windows filesystem path before any Stat/Lstat/EvalSymlinks/OpenRoot
// call (preventing UNC NTLM leaks, device/extended namespace escapes, NTFS ADS
// bypasses, reserved device hangs, trailing dot/space glob bypasses, and drive
// root exposure).
func ValidateWindowsPathSyntax(raw string) error {
	if raw == "" || strings.TrimSpace(raw) == "" {
		return fmt.Errorf("%w: path is empty", ErrUnsafeWindowsPath)
	}
	if hasControlChar(raw) {
		return fmt.Errorf("%w: path contains NUL or control characters", ErrUnsafeWindowsPath)
	}

	// Reject any leading UNC, extended-length, device, or NT object namespace prefix:
	// \\..., //..., \\?\..., \\.\..., \??\..., /\..., \/...
	if hasWindowsNamespaceOrRootRelativePrefix(raw) {
		return fmt.Errorf("%w: UNC, device namespace, or root-relative path is forbidden", ErrUnsafeWindowsPath)
	}

	// Require strict ASCII drive letter prefix: <A-Za-z>:<sep>...
	if len(raw) < 3 || !isASCIILetter(raw[0]) || raw[1] != ':' {
		return fmt.Errorf("%w: absolute Windows drive path (e.g. C:\\...) is required", ErrUnsafeWindowsPath)
	}
	if raw[2] != '\\' && raw[2] != '/' {
		return fmt.Errorf("%w: drive-relative path is forbidden", ErrUnsafeWindowsPath)
	}

	// Reject NTFS Alternate Data Streams (any ':' after the drive prefix X:).
	rest := raw[2:]
	if strings.ContainsRune(rest, ':') {
		return fmt.Errorf("%w: NTFS alternate data stream ':' is forbidden", ErrUnsafeWindowsPath)
	}

	// Inspect every raw path segment before normalization so trailing dots/spaces
	// and reserved device names cannot be hidden behind '..' or cleaned away.
	stack, err := validateAndResolveWindowsSegments(rest, true)
	if err != nil {
		return err
	}
	if len(stack) == 0 {
		return fmt.Errorf("%w: drive root is forbidden", ErrUnsafeWindowsPath)
	}
	return nil
}

// ValidateWindowsRelPathSyntax validates a relative Windows path segment sequence
// (for example a file path inside an already-validated project root) with zero
// syscalls.
func ValidateWindowsRelPathSyntax(rel string) error {
	if rel == "" || strings.TrimSpace(rel) == "" {
		return fmt.Errorf("%w: relative path is empty", ErrUnsafeWindowsPath)
	}
	if hasControlChar(rel) {
		return fmt.Errorf("%w: relative path contains NUL or control characters", ErrUnsafeWindowsPath)
	}
	if hasWindowsNamespaceOrRootRelativePrefix(rel) {
		return fmt.Errorf("%w: relative path must not start with separator or namespace prefix", ErrUnsafeWindowsPath)
	}
	if strings.ContainsRune(rel, ':') {
		return fmt.Errorf("%w: ':' (drive prefix or NTFS ADS) is forbidden in relative path", ErrUnsafeWindowsPath)
	}
	_, err := validateAndResolveWindowsSegments(rel, false)
	return err
}

// IsWindowsReservedDeviceName reports whether segment (after stripping trailing
// dots/spaces and any extension from the first dot onward, matching Win32 file
// parsing rules) matches a Windows DOS reserved device name.
func IsWindowsReservedDeviceName(segment string) bool {
	if segment == "" || segment == "." || segment == ".." {
		return false
	}
	trimmed := strings.TrimRight(segment, ". ")
	if trimmed == "" {
		return false
	}
	upperFull := strings.ToUpper(trimmed)
	if _, ok := windowsReservedDeviceNames[upperFull]; ok {
		return true
	}
	if dot := strings.IndexByte(trimmed, '.'); dot > 0 {
		base := strings.TrimRight(trimmed[:dot], " ")
		if _, ok := windowsReservedDeviceNames[strings.ToUpper(base)]; ok {
			return true
		}
	}
	return false
}

// HasTrailingDotOrSpace reports whether a non-dot path segment ends with '.' or ' ',
// which Win32 silently strips on open and can otherwise bypass secret-file globs.
func HasTrailingDotOrSpace(segment string) bool {
	if segment == "" || segment == "." || segment == ".." {
		return false
	}
	last := segment[len(segment)-1]
	return last == '.' || last == ' '
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if r == 0 || r < 0x20 || r == 0x7f || unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func isASCIILetter(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

func hasWindowsNamespaceOrRootRelativePrefix(s string) bool {
	if s == "" {
		return false
	}
	// Any path starting with '\' or '/' covers:
	// - UNC: \\server\share, //server/share, /\server/share, \/server/share
	// - Extended/Device/NT: \\?\..., \\.\..., \??\..., //?/...
	// - Drive-less root-relative: \foo, /foo
	return s[0] == '\\' || s[0] == '/'
}

func validateAndResolveWindowsSegments(s string, absolute bool) ([]string, error) {
	parts := strings.FieldsFunc(s, func(r rune) bool {
		return r == '\\' || r == '/'
	})
	stack := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(stack) == 0 {
				if absolute {
					return nil, fmt.Errorf("%w: path escapes drive root", ErrUnsafeWindowsPath)
				}
				return nil, fmt.Errorf("%w: relative path escapes root via '..'", ErrUnsafeWindowsPath)
			}
			stack = stack[:len(stack)-1]
			continue
		}
		if HasTrailingDotOrSpace(seg) {
			return nil, fmt.Errorf("%w: path segment %q has forbidden trailing dot or space", ErrUnsafeWindowsPath, seg)
		}
		if IsWindowsReservedDeviceName(seg) {
			return nil, fmt.Errorf("%w: path segment %q is a reserved Windows device name", ErrUnsafeWindowsPath, seg)
		}
		stack = append(stack, seg)
	}
	return stack, nil
}
