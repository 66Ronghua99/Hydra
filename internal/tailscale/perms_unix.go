//go:build unix

package tailscale

import (
	"fmt"
	"os"
	"syscall"
)

func checkOwnerUID(info os.FileInfo, path string) error {
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return fmt.Errorf("cannot determine owner UID for %q", path)
	}
	wantUID := uint32(os.Getuid())
	if st.Uid != wantUID {
		return fmt.Errorf("owner UID mismatch on %q: got %d, want %d", path, st.Uid, wantUID)
	}
	return nil
}
