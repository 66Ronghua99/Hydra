//go:build !windows

package procutil

import (
	"fmt"
	"os/exec"
)

func system32Binary(name string) (string, error) {
	return "", fmt.Errorf("System32 binary %q is only available on Windows", name)
}

func applyWindowsCmdLine(_ *exec.Cmd, _ string) {}
