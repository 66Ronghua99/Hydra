//go:build unix

package adapters

import (
	"os"
	"syscall"
)

// FileInfoInode extracts the platform inode number for a regular file or directory.
func FileInfoInode(info os.FileInfo) uint64 {
	if info == nil {
		return 0
	}
	if st, ok := info.Sys().(*syscall.Stat_t); ok && st != nil {
		return uint64(st.Ino)
	}
	return 0
}

func fileInfoInode(info os.FileInfo) uint64 { return FileInfoInode(info) }

// FilePathInode extracts the Unix inode directly from info without extra syscalls.
func FilePathInode(_ string, info os.FileInfo) uint64 { return FileInfoInode(info) }

// FileHandleInode extracts the Unix inode directly from info without extra syscalls.
func FileHandleInode(_ *os.File, info os.FileInfo) uint64 { return FileInfoInode(info) }
