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

func applyProtectedSDDL(path, sddl string) error {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return fmt.Errorf("parse SDDL: %w", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return fmt.Errorf("extract DACL: %w", err)
	}
	if dacl == nil {
		return fmt.Errorf("refusing to apply nil DACL to %q", path)
	}
	const secInfo = windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, secInfo, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("SetNamedSecurityInfo(%q): %w", path, err)
	}
	return nil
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

// EnsurePrivateDir creates dir (if missing) and applies an NTFS Protected DACL
// granting Full Access with OICI inheritance exclusively to the current user SID
// and Local System. Refuses to operate on symlinks or NTFS Reparse Points.
func EnsurePrivateDir(dir string) error {
	clean, err := validateForACL(dir)
	if err != nil {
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
	return RestrictDir(clean)
}

// RestrictDir applies an NTFS Protected DACL (OICI, current user + SYSTEM only)
// to an existing non-reparse directory.
func RestrictDir(dir string) error {
	clean, err := validateForACL(dir)
	if err != nil {
		return err
	}
	info, err := os.Lstat(clean)
	if err != nil {
		return err
	}
	if IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to restrict reparse point or symlink directory %q", clean)
	}
	if !info.IsDir() {
		return fmt.Errorf("path %q is not a directory", clean)
	}
	sid, err := currentUserSID()
	if err != nil {
		return err
	}
	sddl, err := BuildPrivateDirSDDL(sid)
	if err != nil {
		return err
	}
	return applyProtectedSDDL(clean, sddl)
}

// RestrictFile applies an NTFS Protected DACL (current user + SYSTEM only)
// to an existing regular, non-reparse file.
func RestrictFile(path string) error {
	clean, err := validateForACL(path)
	if err != nil {
		return err
	}
	info, err := os.Lstat(clean)
	if err != nil {
		return err
	}
	if IsReparseOrSymlink(info) {
		return fmt.Errorf("refusing to restrict reparse point or symlink file %q", clean)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("refusing to restrict non-regular file %q", clean)
	}
	sid, err := currentUserSID()
	if err != nil {
		return err
	}
	sddl, err := BuildPrivateFileSDDL(sid)
	if err != nil {
		return err
	}
	return applyProtectedSDDL(clean, sddl)
}
