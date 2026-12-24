//go:build windows

package procutil

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/windows"
)

func system32Binary(name string) (string, error) {
	sysDir, err := windows.GetSystemDirectory()
	if err != nil || sysDir == "" {
		return "", fmt.Errorf("resolve Windows System32 directory: %w", err)
	}
	return filepath.Join(sysDir, name), nil
}

func applyWindowsCmdLine(cmd *exec.Cmd, cmdLine string) {
	if cmd == nil || cmdLine == "" {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CmdLine = cmdLine
}
