package main

import (
	"fmt"
	"os"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/testkit/fakeacp"
)

func main() {
	brainDir := strings.TrimSpace(os.Getenv("HYDRA_AGY_BRAIN_DIR"))
	if brainDir == "" {
		brainDir = strings.TrimSpace(os.Getenv("ACTRLS_AGY_BRAIN_DIR"))
	}
	srv := fakeacp.NewServer(os.Stdin, os.Stdout, brainDir, os.Exit)
	if err := srv.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "fake-acp error: %v\n", err)
		os.Exit(1)
	}
}
