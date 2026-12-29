//go:build darwin

package main

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

func isTerminalFile(f *os.File) bool {
	if f == nil {
		return false
	}
	_, err := unix.IoctlGetTermios(int(f.Fd()), unix.TIOCGETA)
	return err == nil
}

func readHiddenTTYLine(f *os.File, promptOut io.Writer, prompt string) (string, error) {
	if f == nil {
		return "", fmt.Errorf("stdin is nil")
	}
	fd := int(f.Fd())
	orig, err := unix.IoctlGetTermios(fd, unix.TIOCGETA)
	if err != nil {
		return "", fmt.Errorf("stdin is not a terminal: %w", err)
	}
	noEcho := *orig
	noEcho.Lflag &^= unix.ECHO
	if err := unix.IoctlSetTermios(fd, unix.TIOCSETA, &noEcho); err != nil {
		return "", fmt.Errorf("disable terminal echo: %w", err)
	}
	defer func() {
		_ = unix.IoctlSetTermios(fd, unix.TIOCSETA, orig)
		if promptOut != nil {
			_, _ = fmt.Fprintln(promptOut)
		}
	}()
	if promptOut != nil && prompt != "" {
		_, _ = fmt.Fprint(promptOut, prompt)
	}
	line, readErr := bufio.NewReader(io.LimitReader(f, maxEnrollTokenBytes+1)).ReadString('\n')
	if readErr != nil && readErr != io.EOF {
		return "", readErr
	}
	if len(line) > maxEnrollTokenBytes {
		return "", fmt.Errorf("enroll token exceeds %d byte limit", maxEnrollTokenBytes)
	}
	return strings.TrimSpace(line), nil
}
