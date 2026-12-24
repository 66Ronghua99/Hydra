package fssec

import (
	"fmt"
	"regexp"
	"strings"
)

var reWindowsSID = regexp.MustCompile(`^S-1-[0-9]+(-[0-9]+)+$`)

// Win32 access rights required by openHandleNoReparse:
//   - FILE_READ_ATTRIBUTES (0x0080): mandatory for GetFileInformationByHandle
//   - READ_CONTROL (0x00020000): read security descriptor metadata
//   - WRITE_DAC (0x00040000): apply Protected DACL via SetSecurityInfo
const (
	winFileReadAttributes uint32 = 0x00000080
	winReadControl        uint32 = 0x00020000
	winWriteDAC           uint32 = 0x00040000
	winACLHandleAccess    uint32 = winFileReadAttributes | winReadControl | winWriteDAC
)

// ValidateWindowsSID checks that sid is a syntactically valid Windows SID string
// (e.g. "S-1-5-21-...").
func ValidateWindowsSID(sid string) error {
	trimmed := strings.TrimSpace(sid)
	if !reWindowsSID.MatchString(trimmed) {
		return fmt.Errorf("invalid Windows SID %q", sid)
	}
	return nil
}

// BuildPrivateDirSDDL builds a Protected DACL SDDL granting Full Access (FA) with
// Object-Inherit + Container-Inherit (OICI) exclusively to userSID and Local System (SY),
// blocking all inherited ACEs from parent directories.
func BuildPrivateDirSDDL(userSID string) (string, error) {
	if err := ValidateWindowsSID(userSID); err != nil {
		return "", err
	}
	trimmed := strings.TrimSpace(userSID)
	return fmt.Sprintf("D:P(A;OICI;FA;;;%s)(A;OICI;FA;;;SY)", trimmed), nil
}

// BuildPrivateFileSDDL builds a Protected DACL SDDL granting Full Access (FA)
// exclusively to userSID and Local System (SY), blocking all inherited ACEs.
func BuildPrivateFileSDDL(userSID string) (string, error) {
	if err := ValidateWindowsSID(userSID); err != nil {
		return "", err
	}
	trimmed := strings.TrimSpace(userSID)
	return fmt.Sprintf("D:P(A;;FA;;;%s)(A;;FA;;;SY)", trimmed), nil
}
