//go:build !windows

package fssec

func isTransientRenameErr(_ error) bool {
	return false
}
