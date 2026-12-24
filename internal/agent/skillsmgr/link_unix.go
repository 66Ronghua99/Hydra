//go:build !windows

package skillsmgr

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

func createDirLink(targetPath, linkPath string) error {
	return os.Symlink(targetPath, linkPath)
}

func readDirLinkTarget(linkPath string) (string, error) {
	rawTarget, err := os.Readlink(linkPath)
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(rawTarget) {
		rawTarget = filepath.Join(filepath.Dir(linkPath), rawTarget)
	}
	return rawTarget, nil
}

func removeDirLink(linkPath string) error {
	info, err := os.Lstat(linkPath)
	if err != nil {
		return err
	}
	if !fssec.IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to unlink non-symlink path %q", linkPath)
	}
	return os.Remove(linkPath)
}
