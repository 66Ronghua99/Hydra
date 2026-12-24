package files

import (
	"net/url"
	"path/filepath"
	"strings"
)

func buildFileURI(absPath string) string {
	slash := filepath.ToSlash(absPath)
	// Normalize raw backslash Windows paths consistently across hosts.
	slash = strings.ReplaceAll(slash, "\\", "/")
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	return (&url.URL{Scheme: "file", Path: slash}).String()
}
