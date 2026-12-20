//go:build !unix

package hubdial

import "os/exec"

func configureCmdProcGroup(_ *exec.Cmd) {}

func killCmdProcGroup(cmd *exec.Cmd) {
	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}
