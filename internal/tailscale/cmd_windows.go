//go:build windows

package tailscale

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

func configureNoWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	var attr syscall.SysProcAttr
	if cmd.SysProcAttr != nil {
		attr = *cmd.SysProcAttr
	}
	attr.HideWindow = true
	attr.CreationFlags |= windows.CREATE_NO_WINDOW
	cmd.SysProcAttr = &attr
}
