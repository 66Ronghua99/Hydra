//go:build !windows

package tailscale

import "os/exec"

func configureNoWindow(_ *exec.Cmd) {}
