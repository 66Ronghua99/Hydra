//go:build windows

package fssec

import (
	"os"
	"syscall"

	"golang.org/x/sys/windows"
)

// IsReparseOrSymlink reports whether info represents a symbolic link or any
// Windows NTFS Reparse Point (including directory junctions, which Go 1.23+
// reports with os.ModeIrregular rather than os.ModeSymlink).
func IsReparseOrSymlink(info os.FileInfo) bool {
	if info == nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return true
	}
	if data, ok := info.Sys().(*syscall.Win32FileAttributeData); ok && data != nil {
		if data.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return true
		}
	}
	return false
}
