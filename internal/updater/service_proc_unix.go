//go:build unix

package updater

import (
	"os/exec"
	"syscall"
)

func detachRestartHelperCmd(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}
