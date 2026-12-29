//go:build !windows

package fssec

import "os"

// IsReparseOrSymlink reports whether info represents a symbolic link.
func IsReparseOrSymlink(info os.FileInfo) bool {
	if info == nil {
		return false
	}
	return info.Mode()&os.ModeSymlink != 0
}
