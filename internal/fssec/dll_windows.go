//go:build windows

package fssec

import (
	"fmt"

	"golang.org/x/sys/windows"
)

var (
	kernel32DLL                  = windows.NewLazySystemDLL("kernel32.dll")
	procSetDefaultDllDirectories = kernel32DLL.NewProc("SetDefaultDllDirectories")
)

// HardenDLLSearchPath restricts Win32 DLL loading to System32 and the
// application directory, eliminating current-working-directory DLL hijacking.
func HardenDLLSearchPath() error {
	if err := procSetDefaultDllDirectories.Find(); err != nil {
		return fmt.Errorf("locate SetDefaultDllDirectories: %w", err)
	}
	const flags = uintptr(windows.LOAD_LIBRARY_SEARCH_SYSTEM32 | windows.LOAD_LIBRARY_SEARCH_APPLICATION_DIR)
	r1, _, callErr := procSetDefaultDllDirectories.Call(flags)
	if r1 == 0 {
		if callErr != nil && callErr != windows.ERROR_SUCCESS {
			return fmt.Errorf("SetDefaultDllDirectories: %w", callErr)
		}
		return fmt.Errorf("SetDefaultDllDirectories failed")
	}
	return nil
}
