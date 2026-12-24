//go:build windows

package adapters

import (
	"os"

	"golang.org/x/sys/windows"
)

// FileInfoInode returns 0 when only os.FileInfo is supplied on Windows because
// Win32FileAttributeData does not populate NTFS file index numbers. Callers
// should use FilePathInode or FileHandleInode for cross-platform file identity.
func FileInfoInode(_ os.FileInfo) uint64 {
	return 0
}

func fileInfoInode(_ os.FileInfo) uint64 { return 0 }

// FilePathInode opens filePath with FILE_READ_ATTRIBUTES (without following
// reparse points) and computes a stable, non-zero volume-scoped NTFS file ID
// from VolumeSerialNumber and FileIndexHigh/Low.
func FilePathInode(filePath string, info os.FileInfo) uint64 {
	if filePath == "" || info == nil {
		return 0
	}
	ptr, err := windows.UTF16PtrFromString(filePath)
	if err != nil {
		return 0
	}
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	const flags = windows.FILE_FLAG_BACKUP_SEMANTICS | windows.FILE_FLAG_OPEN_REPARSE_POINT
	h, err := windows.CreateFile(ptr, windows.FILE_READ_ATTRIBUTES, share, nil, windows.OPEN_EXISTING, flags, 0)
	if err != nil {
		return 0
	}
	defer windows.CloseHandle(h)

	var bhfi windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(h, &bhfi); err != nil {
		return 0
	}
	return windowsFileID(bhfi.VolumeSerialNumber, bhfi.FileIndexHigh, bhfi.FileIndexLow)
}

// FileHandleInode extracts the volume-scoped NTFS file ID directly from an open *os.File.
func FileHandleInode(f *os.File, info os.FileInfo) uint64 {
	if f == nil || info == nil {
		return 0
	}
	var bhfi windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(f.Fd()), &bhfi); err != nil {
		return 0
	}
	return windowsFileID(bhfi.VolumeSerialNumber, bhfi.FileIndexHigh, bhfi.FileIndexLow)
}
