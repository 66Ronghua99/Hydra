//go:build windows

package procutil

import (
	"fmt"
	"path/filepath"

	"golang.org/x/sys/windows"
)

func system32Binary(name string) (string, error) {
	sysDir, err := windows.GetSystemDirectory()
	if err != nil || sysDir == "" {
		return "", fmt.Errorf("resolve Windows System32 directory: %w", err)
	}
	return filepath.Join(sysDir, name), nil
}
