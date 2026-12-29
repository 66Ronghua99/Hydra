//go:build unix

package files

import "syscall"

func createTestFIFO(path string) (bool, error) {
	return true, syscall.Mkfifo(path, 0o600)
}
