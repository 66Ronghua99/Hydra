//go:build !darwin && !linux

package main

import (
	"fmt"
	"io"
	"os"
)

func isTerminalFile(_ *os.File) bool {
	return false
}

func readHiddenTTYLine(_ *os.File, _ io.Writer, _ string) (string, error) {
	return "", fmt.Errorf("hidden interactive token prompt is not supported on this platform; use --token-file or HYDRA_ENROLL_TOKEN")
}
