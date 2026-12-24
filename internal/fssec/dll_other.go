//go:build !windows

package fssec

// HardenDLLSearchPath is a no-op on non-Windows platforms.
func HardenDLLSearchPath() error {
	return nil
}
