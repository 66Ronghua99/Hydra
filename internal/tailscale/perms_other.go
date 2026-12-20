//go:build !unix

package tailscale

import (
	"fmt"
	"os"
)

func checkOwnerUID(_ os.FileInfo, path string) error {
	return fmt.Errorf("unix UID ownership verification is not supported on this platform (%q)", path)
}
