//go:build !unix && !windows

package adapters

import "os"

// FileInfoInode returns 0 on platforms without Unix or Windows file IDs.
func FileInfoInode(_ os.FileInfo) uint64 {
	return 0
}

func fileInfoInode(_ os.FileInfo) uint64 { return 0 }

// FilePathInode returns 0 on platforms without Unix or Windows file IDs.
func FilePathInode(_ string, _ os.FileInfo) uint64 { return 0 }

// FileHandleInode returns 0 on platforms without Unix or Windows file IDs.
func FileHandleInode(_ *os.File, _ os.FileInfo) uint64 { return 0 }
