//go:build unix

package agy

import (
	"os"
	"syscall"
)

const openReadOnlyFlags = os.O_RDONLY | syscall.O_NONBLOCK | syscall.O_NOFOLLOW
