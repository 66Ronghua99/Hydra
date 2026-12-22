//go:build !unix

package adapters

import "os"

// FileInfoInode returns 0 on platforms without Unix inode numbers.
func FileInfoInode(_ os.FileInfo) uint64 {
	return 0
}

func fileInfoInode(_ os.FileInfo) uint64 { return 0 }
