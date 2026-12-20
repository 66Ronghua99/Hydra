package main

import (
	"fmt"
	"io"
	"os"
	"strings"
)

const maxEnrollTokenBytes = 4096

type enrollTokenSource struct {
	flagToken     string
	tokenFile     string
	getenv        func(string) string
	stdin         io.Reader
	stdinFile     *os.File
	stderr        io.Writer
	isTTY         func(*os.File) bool
	readHiddenTTY func(*os.File, io.Writer, string) (string, error)
}

func resolveEnrollToken(src enrollTokenSource) (string, error) {
	flagTok := strings.TrimSpace(src.flagToken)
	tokFile := strings.TrimSpace(src.tokenFile)
	if flagTok != "" && tokFile != "" {
		return "", fmt.Errorf("--token and --token-file are mutually exclusive")
	}

	if tokFile != "" {
		return readTokenFromFileOrStdin(tokFile, src.stdin)
	}

	if flagTok != "" {
		if src.stderr != nil {
			_, _ = fmt.Fprintln(src.stderr, "WARNING: passing --token on the command line exposes it in process listings (/proc); prefer --token-file, HYDRA_ENROLL_TOKEN, or hidden interactive input")
		}
		return validateEnrollTokenValue(flagTok)
	}

	if src.getenv != nil {
		if envTok := strings.TrimSpace(src.getenv("HYDRA_ENROLL_TOKEN")); envTok != "" {
			return validateEnrollTokenValue(envTok)
		}
	}

	isTTYFn := src.isTTY
	if isTTYFn == nil {
		isTTYFn = isTerminalFile
	}
	readTTYFn := src.readHiddenTTY
	if readTTYFn == nil {
		readTTYFn = readHiddenTTYLine
	}
	if src.stdinFile != nil && isTTYFn(src.stdinFile) {
		tok, err := readTTYFn(src.stdinFile, src.stderr, "Pairing token (hidden): ")
		if err != nil {
			return "", fmt.Errorf("read pairing token from terminal: %w", err)
		}
		return validateEnrollTokenValue(tok)
	}

	return "", fmt.Errorf("pairing token is required (provide --token-file <path|->, HYDRA_ENROLL_TOKEN, or run interactively in a TTY)")
}

func readTokenFromFileOrStdin(path string, stdin io.Reader) (string, error) {
	if path == "-" {
		if stdin == nil {
			return "", fmt.Errorf("stdin reader is unavailable for --token-file -")
		}
		raw, err := io.ReadAll(io.LimitReader(stdin, maxEnrollTokenBytes+1))
		if err != nil {
			return "", fmt.Errorf("read pairing token from stdin: %w", err)
		}
		if len(raw) > maxEnrollTokenBytes {
			return "", fmt.Errorf("pairing token from stdin exceeds %d byte limit", maxEnrollTokenBytes)
		}
		return validateEnrollTokenValue(strings.TrimSpace(string(raw)))
	}

	if strings.ContainsAny(path, "\x00\r\n") {
		return "", fmt.Errorf("invalid --token-file path")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", fmt.Errorf("lstat token file %q: %w", path, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("refusing to read symlink token file %q", path)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("token file %q must be a regular file", path)
	}
	if info.Size() > maxEnrollTokenBytes {
		return "", fmt.Errorf("token file %q exceeds %d byte limit", path, maxEnrollTokenBytes)
	}
	f, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("open token file %q: %w", path, err)
	}
	defer f.Close()
	fInfo, err := f.Stat()
	if err != nil {
		return "", fmt.Errorf("stat open token file %q: %w", path, err)
	}
	if !fInfo.Mode().IsRegular() || !os.SameFile(info, fInfo) {
		return "", fmt.Errorf("token file %q changed or is not a regular file", path)
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxEnrollTokenBytes+1))
	if err != nil {
		return "", fmt.Errorf("read token file %q: %w", path, err)
	}
	if len(raw) > maxEnrollTokenBytes {
		return "", fmt.Errorf("token file %q exceeds %d byte limit", path, maxEnrollTokenBytes)
	}
	return validateEnrollTokenValue(strings.TrimSpace(string(raw)))
}

func validateEnrollTokenValue(tok string) (string, error) {
	trimmed := strings.TrimSpace(tok)
	if trimmed == "" {
		return "", fmt.Errorf("pairing token must not be empty")
	}
	if strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", fmt.Errorf("pairing token must not contain control characters")
	}
	return trimmed, nil
}
