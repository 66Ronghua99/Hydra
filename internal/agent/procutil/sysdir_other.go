//go:build !windows

package procutil

import "fmt"

func system32Binary(name string) (string, error) {
	return "", fmt.Errorf("System32 binary %q is only available on Windows", name)
}
