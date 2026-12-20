//go:build !darwin && !linux

package main

import (
	"fmt"
	"io"
	"os"
)

const maxSecretPromptBytes = 4096

func isTerminalFile(_ *os.File) bool {
	return false
}

func readHiddenTTYLine(_ *os.File, _ io.Writer, _ string) (string, error) {
	return "", fmt.Errorf("hidden interactive prompt is not supported on this platform; use environment variables or --token-file")
}
