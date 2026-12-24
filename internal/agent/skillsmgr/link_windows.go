//go:build windows

package skillsmgr

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/66Ronghua99/Hydra/internal/fssec"
	"golang.org/x/sys/windows"
)

// createDirLink creates an NTFS Directory Junction (IO_REPARSE_TAG_MOUNT_POINT)
// at linkPath pointing to targetPath. Works for standard non-admin Windows users
// without requiring Administrator privileges or Windows Developer Mode.
func createDirLink(targetPath, linkPath string) error {
	absTarget, err := filepath.Abs(targetPath)
	if err != nil {
		return fmt.Errorf("resolve target path: %w", err)
	}
	absTarget = filepath.Clean(absTarget)
	if err := fssec.ValidateWindowsPathSyntax(absTarget); err != nil {
		return fmt.Errorf("unsafe junction target: %w", err)
	}
	tInfo, err := os.Lstat(absTarget)
	if err != nil {
		return fmt.Errorf("stat junction target: %w", err)
	}
	if fssec.IsReparseOrSymlink(tInfo) || !tInfo.IsDir() {
		return fmt.Errorf("junction target %q must be a real directory", absTarget)
	}

	absLink, err := filepath.Abs(linkPath)
	if err != nil {
		return fmt.Errorf("resolve link path: %w", err)
	}
	absLink = filepath.Clean(absLink)
	if err := fssec.ValidateWindowsPathSyntax(absLink); err != nil {
		return fmt.Errorf("unsafe junction link path: %w", err)
	}

	buf, err := encodeMountPointReparseBuffer(absTarget)
	if err != nil {
		return err
	}

	linkPtr, err := windows.UTF16PtrFromString(absLink)
	if err != nil {
		return err
	}
	if err := windows.CreateDirectory(linkPtr, nil); err != nil {
		return fmt.Errorf("create junction directory %q: %w", absLink, err)
	}

	const access = windows.GENERIC_WRITE | windows.FILE_READ_ATTRIBUTES
	const flags = windows.FILE_FLAG_OPEN_REPARSE_POINT | windows.FILE_FLAG_BACKUP_SEMANTICS
	h, err := windows.CreateFile(linkPtr, access, 0, nil, windows.OPEN_EXISTING, flags, 0)
	if err != nil {
		_ = windows.RemoveDirectory(linkPtr)
		return fmt.Errorf("open junction handle %q: %w", absLink, err)
	}

	var bytesReturned uint32
	ioctlErr := windows.DeviceIoControl(
		h,
		windows.FSCTL_SET_REPARSE_POINT,
		&buf[0],
		uint32(len(buf)),
		nil,
		0,
		&bytesReturned,
		nil,
	)
	closeErr := windows.CloseHandle(h)
	if ioctlErr != nil {
		_ = windows.RemoveDirectory(linkPtr)
		return fmt.Errorf("set NTFS junction %q -> %q: %w", absLink, absTarget, ioctlErr)
	}
	if closeErr != nil {
		return closeErr
	}
	return nil
}

// readDirLinkTarget reads the target of an NTFS Directory Junction or Windows
// symlink via FSCTL_GET_REPARSE_POINT without following the reparse point.
func readDirLinkTarget(linkPath string) (string, error) {
	absLink, err := filepath.Abs(linkPath)
	if err != nil {
		return "", err
	}
	absLink = filepath.Clean(absLink)
	if err := fssec.ValidateWindowsPathSyntax(absLink); err != nil {
		return "", err
	}
	linkPtr, err := windows.UTF16PtrFromString(absLink)
	if err != nil {
		return "", err
	}
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	const flags = windows.FILE_FLAG_OPEN_REPARSE_POINT | windows.FILE_FLAG_BACKUP_SEMANTICS
	h, err := windows.CreateFile(linkPtr, windows.FILE_READ_ATTRIBUTES, share, nil, windows.OPEN_EXISTING, flags, 0)
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(h)

	buf := make([]byte, winMaxReparseBufferBytes)
	var bytesReturned uint32
	if err := windows.DeviceIoControl(
		h,
		windows.FSCTL_GET_REPARSE_POINT,
		nil,
		0,
		&buf[0],
		uint32(len(buf)),
		&bytesReturned,
		nil,
	); err != nil {
		return "", err
	}
	target, isRel, err := decodeReparseTarget(buf[:bytesReturned])
	if err != nil {
		return "", err
	}
	if isRel {
		resolved := filepath.Clean(filepath.Join(filepath.Dir(absLink), target))
		if err := fssec.ValidateWindowsPathSyntax(resolved); err != nil {
			return "", err
		}
		return resolved, nil
	}
	return filepath.Clean(target), nil
}

// removeDirLink removes ONLY the junction/symlink reparse point itself,
// never touching the target directory's contents.
func removeDirLink(linkPath string) error {
	info, err := os.Lstat(linkPath)
	if err != nil {
		return err
	}
	if !fssec.IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to unlink non-reparse path %q", linkPath)
	}
	return os.Remove(linkPath)
}
