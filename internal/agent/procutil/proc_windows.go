//go:build windows

package procutil

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// SignalKind represents a cross-platform termination escalation signal.
type SignalKind int

const (
	SignalInterrupt SignalKind = iota + 1
	SignalTerminate
	SignalKill
)

const (
	winStillActive   = 259
	taskkillTimeout  = 5 * time.Second
)

// ConfigureNoWindow prevents Windows from flashing a console window when
// launching child processes from a GUI/desktop parent.
func ConfigureNoWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	var attr syscall.SysProcAttr
	if cmd.SysProcAttr != nil {
		attr = *cmd.SysProcAttr
	}
	attr.HideWindow = true
	attr.CreationFlags |= windows.CREATE_NO_WINDOW
	cmd.SysProcAttr = &attr
}

// ConfigureProcessGroup configures cmd with CREATE_NO_WINDOW and
// CREATE_NEW_PROCESS_GROUP on Windows.
func ConfigureProcessGroup(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	var attr syscall.SysProcAttr
	if cmd.SysProcAttr != nil {
		attr = *cmd.SysProcAttr
	}
	attr.HideWindow = true
	attr.CreationFlags |= windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP
	cmd.SysProcAttr = &attr
}

// ConfigureDetached configures cmd for background console-less execution on Windows.
// Note: CREATE_NO_WINDOW and DETACHED_PROCESS are mutually exclusive in Win32
// CreateProcess; CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP keeps stdio pipes
// functional without allocating a console window.
func ConfigureDetached(cmd *exec.Cmd) {
	ConfigureProcessGroup(cmd)
}

// ProcessGroup owns a Win32 Job Object (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)
// bound to a child process so the entire descendant process tree is terminated
// reliably on explicit teardown or parent crash.
type ProcessGroup struct {
	mu   sync.Mutex
	pid  int
	proc *os.Process
	job  windows.Handle
}

// StartProcessGroup starts cmd suspended with CREATE_NO_WINDOW, assigns it to a
// dedicated Win32 Job Object configured with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
// and resumes its primary thread so no descendant can escape the job.
func StartProcessGroup(cmd *exec.Cmd) (*ProcessGroup, error) {
	return startJobProcess(cmd)
}

// StartDetachedProcessGroup starts cmd under a console-less process group on Windows.
func StartDetachedProcessGroup(cmd *exec.Cmd) (*ProcessGroup, error) {
	return startJobProcess(cmd)
}

func startJobProcess(cmd *exec.Cmd) (*ProcessGroup, error) {
	if cmd == nil {
		return nil, fmt.Errorf("command is required")
	}

	job, jobErr := createKillOnCloseJob()

	var attr syscall.SysProcAttr
	if cmd.SysProcAttr != nil {
		attr = *cmd.SysProcAttr
	}
	attr.HideWindow = true
	attr.CreationFlags |= windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP
	usedSuspended := false
	if jobErr == nil && job != 0 {
		attr.CreationFlags |= windows.CREATE_SUSPENDED
		usedSuspended = true
	}
	cmd.SysProcAttr = &attr

	if err := cmd.Start(); err != nil {
		if job != 0 {
			_ = windows.CloseHandle(job)
		}
		return nil, err
	}

	pid := cmd.Process.Pid
	if job != 0 {
		if assignErr := assignPIDToJob(job, uint32(pid)); assignErr != nil {
			// Fall back cleanly: close unused job handle so Kill() uses taskkill.exe.
			_ = windows.CloseHandle(job)
			job = 0
		}
	}

	if usedSuspended {
		if resumeErr := resumeProcessThreads(uint32(pid)); resumeErr != nil {
			// Never leave a child process permanently suspended.
			if job != 0 {
				_ = windows.TerminateJobObject(job, 1)
				_ = windows.CloseHandle(job)
			}
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
			return nil, fmt.Errorf("resume suspended child process %d: %w", pid, resumeErr)
		}
	}

	return &ProcessGroup{
		pid:  pid,
		proc: cmd.Process,
		job:  job,
	}, nil
}

func createKillOnCloseJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	)
	if err != nil {
		_ = windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

func assignPIDToJob(job windows.Handle, pid uint32) error {
	const access = windows.PROCESS_SET_QUOTA | windows.PROCESS_TERMINATE
	procHandle, err := windows.OpenProcess(access, false, pid)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(procHandle)
	return windows.AssignProcessToJobObject(job, procHandle)
}

func resumeProcessThreads(pid uint32) error {
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(snap)

	var te windows.ThreadEntry32
	te.Size = uint32(unsafe.Sizeof(te))
	if err := windows.Thread32First(snap, &te); err != nil {
		return err
	}

	resumed := 0
	var lastErr error
	for {
		if te.OwnerProcessID == pid {
			th, openErr := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, te.ThreadID)
			if openErr != nil {
				lastErr = openErr
			} else {
				_, resErr := windows.ResumeThread(th)
				_ = windows.CloseHandle(th)
				if resErr != nil {
					lastErr = resErr
				} else {
					resumed++
				}
			}
		}
		te.Size = uint32(unsafe.Sizeof(te))
		if err := windows.Thread32Next(snap, &te); err != nil {
			break
		}
	}
	if resumed == 0 {
		if lastErr != nil {
			return lastErr
		}
		return fmt.Errorf("no threads found for process %d", pid)
	}
	return nil
}

// PID returns the child process ID.
func (pg *ProcessGroup) PID() int {
	if pg == nil {
		return 0
	}
	return pg.pid
}

// Alive reports whether the root child process is still running.
func (pg *ProcessGroup) Alive() bool {
	if pg == nil {
		return false
	}
	return IsProcessGroupAlive(pg.pid)
}

// Signal applies a Windows termination escalation step. Interrupt is a graceful
// no-op for console-less stdio children (callers close stdin first); Terminate
// and Kill terminate the Job Object or fall back to System32\taskkill.exe /T /F.
func (pg *ProcessGroup) Signal(sig SignalKind) error {
	if pg == nil {
		return os.ErrProcessDone
	}
	if sig == SignalInterrupt {
		return nil
	}
	return pg.Kill()
}

// Interrupt is a graceful no-op on console-less Windows children.
func (pg *ProcessGroup) Interrupt() error { return nil }

// Terminate terminates the child process tree via Job Object or taskkill fallback.
func (pg *ProcessGroup) Terminate() error { return pg.Kill() }

// Kill forcefully terminates the entire child process tree.
func (pg *ProcessGroup) Kill() error {
	if pg == nil {
		return os.ErrProcessDone
	}
	pg.mu.Lock()
	job := pg.job
	pg.job = 0
	pid := pg.pid
	proc := pg.proc
	pg.mu.Unlock()

	if job != 0 {
		termErr := windows.TerminateJobObject(job, 1)
		_ = windows.CloseHandle(job)
		if termErr == nil {
			return nil
		}
	}
	err := KillProcessTree(pid)
	if proc != nil {
		_ = proc.Kill()
	}
	return err
}

// Close releases the underlying Win32 Job Object handle. Call only after the
// child process has exited (or when tearing down), because
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE terminates remaining members on close.
func (pg *ProcessGroup) Close() error {
	if pg == nil {
		return nil
	}
	pg.mu.Lock()
	job := pg.job
	pg.job = 0
	pg.mu.Unlock()
	if job != 0 {
		return windows.CloseHandle(job)
	}
	return nil
}

// IsProcessGroupAlive reports whether pid is still running on Windows.
func IsProcessGroupAlive(pid int) bool {
	if !IsSafeTargetPID(pid) {
		return false
	}
	return IsPIDAlive(pid)
}

// IsPIDAlive reports whether a single process with pid is still active on Windows.
func IsPIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == winStillActive
}

// KillPID forcefully terminates a single process pid on Windows after safety guards.
func KillPID(pid int) error {
	if !IsSafeTargetPID(pid) {
		return os.ErrProcessDone
	}
	h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		if !IsPIDAlive(pid) {
			return os.ErrProcessDone
		}
		return err
	}
	defer windows.CloseHandle(h)
	if err := windows.TerminateProcess(h, 1); err != nil {
		if !IsPIDAlive(pid) {
			return os.ErrProcessDone
		}
		return err
	}
	return nil
}

// SendGroupSignal delivers a termination escalation to pid on Windows.
func SendGroupSignal(pid int, sig SignalKind) error {
	if !IsSafeTargetPID(pid) {
		return os.ErrProcessDone
	}
	if sig == SignalInterrupt {
		return nil
	}
	return KillProcessTree(pid)
}

// KillProcessTree terminates pid and all of its descendants on Windows using
// System32\taskkill.exe /T /F /PID (resolved strictly via GetSystemDirectory,
// never PATH), with direct TerminateProcess fallback.
func KillProcessTree(pid int) error {
	if !IsSafeTargetPID(pid) {
		return os.ErrProcessDone
	}
	var tkErr error
	if sysDir, err := windows.GetSystemDirectory(); err == nil && sysDir != "" {
		taskkill := filepath.Join(sysDir, "taskkill.exe")
		ctx, cancel := context.WithTimeout(context.Background(), taskkillTimeout)
		cmd := exec.CommandContext(ctx, taskkill, "/T", "/F", "/PID", strconv.Itoa(pid))
		ConfigureNoWindow(cmd)
		tkErr = cmd.Run()
		cancel()
		if tkErr == nil {
			return nil
		}
	}
	h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid))
	if err != nil {
		if !IsProcessGroupAlive(pid) {
			return os.ErrProcessDone
		}
		if tkErr != nil {
			return tkErr
		}
		return err
	}
	defer windows.CloseHandle(h)
	if err := windows.TerminateProcess(h, 1); err != nil {
		if !IsProcessGroupAlive(pid) {
			return os.ErrProcessDone
		}
		return err
	}
	return nil
}

// IsSafeTargetPID reports whether pid is a valid non-system, non-self, non-parent target.
func IsSafeTargetPID(pid int) bool {
	return pid > 1 && pid != os.Getpid() && pid != os.Getppid()
}
