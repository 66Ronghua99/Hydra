package procutil

import "os"

// isSafeTargetPIDForOS enforces OS-specific unsafe PID guards:
// - Unix: rejects PID <= 1 (PID 0 process group broadcast, PID 1 init/launchd), self, and parent.
// - Windows: rejects PID <= 4 (PID 0 System Idle, PID 4 System kernel process), self, and parent.
func isSafeTargetPIDForOS(pid, selfPID, ppid int, goos string) bool {
	minPID := 1
	if goos == "windows" {
		minPID = 4
	}
	return pid > minPID && pid != selfPID && pid != ppid
}

func currentSafeTargetPID(pid int, goos string) bool {
	return isSafeTargetPIDForOS(pid, os.Getpid(), os.Getppid(), goos)
}
