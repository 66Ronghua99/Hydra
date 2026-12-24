//go:build !unix

package agy

import "os"

const openReadOnlyFlags = os.O_RDONLY
