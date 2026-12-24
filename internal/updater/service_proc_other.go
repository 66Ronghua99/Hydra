//go:build !unix

package updater

import "os/exec"

func detachRestartHelperCmd(_ *exec.Cmd) {}
