//go:build unix

package procutil

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
)

// SignalKind represents a cross-platform termination escalation signal.
type SignalKind int

const (
	SignalInterrupt SignalKind = iota + 1
	SignalTerminate
	SignalKill
)

// ConfigureNoWindow is a no-op on Unix.
func ConfigureNoWindow(_ *exec.Cmd) {}

// ConfigureProcessGroup places cmd in its own POSIX process group (Setpgid=true).
func ConfigureProcessGroup(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		return
	}
	attr := *cmd.SysProcAttr
	attr.Setpgid = true
	cmd.SysProcAttr = &attr
}

// ConfigureDetached starts cmd in a new session (Setsid=true) detached from
// the parent process group / controlling terminal.
func ConfigureDetached(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		return
	}
	attr := *cmd.SysProcAttr
	attr.Setsid = true
	cmd.SysProcAttr = &attr
}

// ProcessGroup manages the lifetime and whole-tree termination of a started child.
type ProcessGroup struct {
	pid int
}

// StartProcessGroup configures cmd in its own process group and starts it.
func StartProcessGroup(cmd *exec.Cmd) (*ProcessGroup, error) {
	ConfigureProcessGroup(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &ProcessGroup{pid: cmd.Process.Pid}, nil
}

// StartDetachedProcessGroup configures cmd in a detached session and starts it.
func StartDetachedProcessGroup(cmd *exec.Cmd) (*ProcessGroup, error) {
	ConfigureDetached(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &ProcessGroup{pid: cmd.Process.Pid}, nil
}

// PID returns the child process ID.
func (pg *ProcessGroup) PID() int {
	if pg == nil {
		return 0
	}
	return pg.pid
}

// Alive reports whether any process remains in the child's process group.
func (pg *ProcessGroup) Alive() bool {
	if pg == nil {
		return false
	}
	return IsProcessGroupAlive(pg.pid)
}

// Signal sends an escalation signal to the child's process group.
func (pg *ProcessGroup) Signal(sig SignalKind) error {
	if pg == nil {
		return os.ErrProcessDone
	}
	return SendGroupSignal(pg.pid, sig)
}

// Interrupt sends SIGINT to the process group.
func (pg *ProcessGroup) Interrupt() error { return pg.Signal(SignalInterrupt) }

// Terminate sends SIGTERM to the process group.
func (pg *ProcessGroup) Terminate() error { return pg.Signal(SignalTerminate) }

// Kill sends SIGKILL to the process group.
func (pg *ProcessGroup) Kill() error { return pg.Signal(SignalKill) }

// Close releases platform resources held for the process group (no-op on Unix).
func (pg *ProcessGroup) Close() error { return nil }

// IsProcessGroupAlive reports whether pid's process group still has live processes.
func IsProcessGroupAlive(pid int) bool {
	if !IsSafeTargetPID(pid) {
		return false
	}
	return syscall.Kill(-pid, 0) == nil
}

// IsPIDAlive reports whether a single process with pid exists and is signalable.
func IsPIDAlive(pid int) bool {
	return pid > 0 && syscall.Kill(pid, 0) == nil
}

// KillPID forcefully terminates a single process pid after safety guards.
func KillPID(pid int) error {
	if !IsSafeTargetPID(pid) {
		return os.ErrProcessDone
	}
	err := syscall.Kill(pid, syscall.SIGKILL)
	if errors.Is(err, syscall.ESRCH) {
		return os.ErrProcessDone
	}
	return err
}

// SendGroupSignal delivers sig to -pid after guarding against PID <= 1, self, or parent.
func SendGroupSignal(pid int, sig SignalKind) error {
	if !IsSafeTargetPID(pid) {
		return os.ErrProcessDone
	}
	var sysSig syscall.Signal
	switch sig {
	case SignalInterrupt:
		sysSig = syscall.SIGINT
	case SignalTerminate:
		sysSig = syscall.SIGTERM
	case SignalKill:
		sysSig = syscall.SIGKILL
	default:
		sysSig = syscall.SIGTERM
	}
	err := syscall.Kill(-pid, sysSig)
	if errors.Is(err, syscall.ESRCH) {
		return os.ErrProcessDone
	}
	return err
}

// KillProcessTree forcefully kills the process group rooted at pid.
func KillProcessTree(pid int) error {
	return SendGroupSignal(pid, SignalKill)
}

// IsSafeTargetPID reports whether pid is a valid non-system, non-self, non-parent target.
func IsSafeTargetPID(pid int) bool {
	return pid > 1 && pid != os.Getpid() && pid != os.Getppid()
}
