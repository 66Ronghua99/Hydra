//go:build windows

package fssec

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func currentUserSID() (string, error) {
	var token windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_QUERY, &token); err != nil {
		return "", fmt.Errorf("open process token: %w", err)
	}
	defer token.Close()

	tu, err := token.GetTokenUser()
	if err != nil {
		return "", fmt.Errorf("get token user: %w", err)
	}
	if tu == nil || tu.User.Sid == nil {
		return "", fmt.Errorf("empty token user SID")
	}
	return tu.User.Sid.String(), nil
}

func applyProtectedSDDLToHandle(handle windows.Handle, sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return fmt.Errorf("parse SDDL: %w", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("extract DACL: %w", err)
	}
	if dacl == nil {
		return fmt.Errorf("refusing to apply nil DACL")
	}
	const secInfo = windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION
	if err := windows.SetSecurityInfo(handle, windows.SE_FILE_OBJECT, secInfo, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("SetSecurityInfo: %w", err)
	}
	return nil
}

// Compile-time assertions that cross-platform Win32 access mask constants match
// golang.org/x/sys/windows exactly.
var (
	_ [windows.FILE_READ_ATTRIBUTES - winFileReadAttributes]struct{}
	_ [winFileReadAttributes - windows.FILE_READ_ATTRIBUTES]struct{}
	_ [windows.READ_CONTROL - winReadControl]struct{}
	_ [winReadControl - windows.READ_CONTROL]struct{}
	_ [windows.WRITE_DAC - winWriteDAC]struct{}
	_ [winWriteDAC - windows.WRITE_DAC]struct{}
)

func openHandleNoReparse(clean string, expectDir bool) (windows.Handle, windows.ByHandleFileInformation, error) {
	var zero windows.ByHandleFileInformation
	ptr, err := windows.UTF16PtrFromString(clean)
	if err != nil {
		return 0, zero, err
	}
	const access = winACLHandleAccess
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	const flags = windows.FILE_FLAG_OPEN_REPARSE_POINT | windows.FILE_FLAG_BACKUP_SEMANTICS
	h, err := windows.CreateFile(ptr, access, share, nil, windows.OPEN_EXISTING, flags, 0)
	if err != nil {
		return 0, zero, fmt.Errorf("open handle for ACL (%q): %w", clean, err)
	}

	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &info); err != nil {
		_ = windows.CloseHandle(h)
		return 0, zero, fmt.Errorf("GetFileInformationByHandle(%q): %w", clean, err)
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(h)
		return 0, zero, fmt.Errorf("refusing to restrict reparse point or symlink %q", clean)
	}
	isDir := info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
	if expectDir && !isDir {
		_ = windows.CloseHandle(h)
		return 0, zero, fmt.Errorf("path %q is not a directory", clean)
	}
	if !expectDir && isDir {
		_ = windows.CloseHandle(h)
		return 0, zero, fmt.Errorf("refusing to restrict directory %q as regular file", clean)
	}
	return h, info, nil
}

func validateForACL(path string) (string, error) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return "", fmt.Errorf("%w: empty path", ErrUnsafeWindowsPath)
	}
	if hasControlChar(trimmed) || hasWindowsNamespaceOrRootRelativePrefix(trimmed) {
		return "", fmt.Errorf("%w: refusing ACL update on unsafe path %q", ErrUnsafeWindowsPath, path)
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", err
	}
	clean := filepath.Clean(abs)
	if err := ValidateWindowsPathSyntax(clean); err != nil {
		return "", err
	}
	return clean, nil
}

// rejectExistingAncestorReparsePoints walks every existing path component from
// the volume root down to target and fails closed if any existing ancestor is a
// symlink/NTFS Reparse Point (or a non-directory intermediate component).
func rejectExistingAncestorReparsePoints(clean string, includeLeaf bool) error {
	vol := filepath.VolumeName(clean)
	rest := strings.TrimPrefix(clean, vol)
	rest = strings.TrimLeft(rest, `\/`)
	if rest == "" {
		return nil
	}
	segs := strings.Split(rest, string(filepath.Separator))
	limit := len(segs)
	if !includeLeaf {
		limit--
	}
	cur := vol + string(filepath.Separator)
	for i := 0; i < limit; i++ {
		if segs[i] == "" {
			continue
		}
		cur = filepath.Join(cur, segs[i])
		info, err := os.Lstat(cur)
		if err != nil {
			if os.IsNotExist(err) {
				// Remaining deeper directories do not exist yet.
				return nil
			}
			return err
		}
		if IsReparseOrSymlink(info) {
			return fmt.Errorf("refusing to traverse or modify reparse point %q", cur)
		}
		isStrictAncestor := i < len(segs)-1
		if isStrictAncestor && !info.IsDir() {
			return fmt.Errorf("ancestor path %q is not a directory", cur)
		}
	}
	return nil
}

func isHostTempDir(clean string) bool {
	tmp := strings.TrimSpace(os.TempDir())
	if tmp == "" {
		return false
	}
	if absTmp, err := filepath.Abs(tmp); err == nil {
		tmp = filepath.Clean(absTmp)
	} else {
		tmp = filepath.Clean(tmp)
	}
	return strings.EqualFold(clean, tmp)
}

// EnsurePrivateDir creates dir (if missing) and applies an NTFS Protected DACL
// granting Full Access with OICI inheritance exclusively to the current user SID
// and Local System via handle-based SetSecurityInfo. Refuses to traverse or
// modify symlinks/NTFS Reparse Points and skips mutating the shared host TempDir.
func EnsurePrivateDir(dir string) error {
	clean, err := validateForACL(dir)
	if err != nil {
		return err
	}
	if err := rejectExistingAncestorReparsePoints(clean, true); err != nil {
		return err
	}
	if info, statErr := os.Lstat(clean); statErr == nil {
		if IsReparseOrSymlink(info) {
			return fmt.Errorf("refusing to restrict reparse point or symlink directory %q", clean)
		}
		if !info.IsDir() {
			return fmt.Errorf("path %q exists and is not a directory", clean)
		}
	} else if !os.IsNotExist(statErr) {
		return statErr
	}
	if err := os.MkdirAll(clean, 0o700); err != nil {
		return err
	}
	if isHostTempDir(clean) {
		return nil
	}
	return RestrictDir(clean)
}

// RestrictDir applies an NTFS Protected DACL (OICI, current user + SYSTEM only)
// to an existing non-reparse directory via handle-based SetSecurityInfo.
func RestrictDir(dir string) error {
	clean, err := validateForACL(dir)
	if err != nil {
		return err
	}
	if err := rejectExistingAncestorReparsePoints(clean, false); err != nil {
		return err
	}
	h, _, err := openHandleNoReparse(clean, true)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)

	sid, err := currentUserSID()
	if err != nil {
		return err
	}
	sddl, err := BuildPrivateDirSDDL(sid)
	if err != nil {
		return err
	}
	return applyProtectedSDDLToHandle(h, sddl)
}

// RestrictFile applies an NTFS Protected DACL (current user + SYSTEM only)
// to an existing regular, non-reparse file via handle-based SetSecurityInfo.
func RestrictFile(path string) error {
	clean, err := validateForACL(path)
	if err != nil {
		return err
	}
	if err := rejectExistingAncestorReparsePoints(clean, false); err != nil {
		return err
	}
	h, _, err := openHandleNoReparse(clean, false)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)

	sid, err := currentUserSID()
	if err != nil {
		return err
	}
	sddl, err := BuildPrivateFileSDDL(sid)
	if err != nil {
		return err
	}
	return applyProtectedSDDLToHandle(h, sddl)
}

// restrictOpenTempFileBeforeWrite applies a Protected DACL to an open 0-byte
// temporary file BEFORE secret data is written, verifying via file index that
// the WRITE_DAC handle refers to the exact same file object as f (zero TOCTOU).
func restrictOpenTempFileBeforeWrite(f *os.File) error {
	clean, err := validateForACL(f.Name())
	if err != nil {
		return err
	}
	var openInfo windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &openInfo); err != nil {
		return fmt.Errorf("stat open temp handle: %w", err)
	}
	h, aclInfo, err := openHandleNoReparse(clean, false)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(h)

	if openInfo.VolumeSerialNumber != aclInfo.VolumeSerialNumber ||
		openInfo.FileIndexHigh != aclInfo.FileIndexHigh ||
		openInfo.FileIndexLow != aclInfo.FileIndexLow {
		return fmt.Errorf("temp file %q changed between create and ACL apply", clean)
	}

	sid, err := currentUserSID()
	if err != nil {
		return err
	}
	sddl, err := BuildPrivateFileSDDL(sid)
	if err != nil {
		return err
	}
	return applyProtectedSDDLToHandle(h, sddl)
}
