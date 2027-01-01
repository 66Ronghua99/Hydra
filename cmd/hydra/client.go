package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	defaultDialRetryMaxWait = 15 * time.Second
	maxDialRetryMaxWait     = 60 * time.Second
	initialDialRetryBackoff = 100 * time.Millisecond
	maxDialRetryBackoff     = 500 * time.Millisecond
)

type cliClient struct {
	sockPath string
	token    string
	asJSON   bool
	hc       *http.Client
}

func defaultSockPath() string {
	if env := strings.TrimSpace(os.Getenv("HYDRA_RUN_SOCK")); env != "" {
		return env
	}
	if env := strings.TrimSpace(os.Getenv("HYDRA_SOCK")); env != "" {
		return env
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".hydra", "run", "control.sock")
}

func defaultRunTokenFile() string {
	if env := strings.TrimSpace(os.Getenv("HYDRA_RUN_TOKEN_FILE")); env != "" {
		return env
	}
	return strings.TrimSpace(os.Getenv("HYDRA_TOKEN_FILE"))
}

func dialRetryMaxWait() time.Duration {
	raw := strings.TrimSpace(os.Getenv("HYDRA_DIAL_RETRY_MS"))
	if raw == "" {
		return defaultDialRetryMaxWait
	}
	ms, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || ms < 0 {
		return defaultDialRetryMaxWait
	}
	if ms == 0 {
		return 0
	}
	maxMs := int64(maxDialRetryMaxWait / time.Millisecond)
	if ms > maxMs {
		ms = maxMs
	}
	return time.Duration(ms) * time.Millisecond
}

func isTransientUnixDialErr(err error) bool {
	return errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, syscall.ENOENT) ||
		errors.Is(err, syscall.ECONNREFUSED) ||
		errors.Is(err, syscall.EAGAIN)
}

func dialUnixWithRetry(ctx context.Context, sockPath string, maxWait time.Duration) (net.Conn, error) {
	var d net.Dialer
	deadline := time.Now().Add(maxWait)
	backoff := initialDialRetryBackoff

	for {
		conn, err := d.DialContext(ctx, "unix", sockPath)
		if err == nil {
			return conn, nil
		}
		if maxWait <= 0 || ctx.Err() != nil || !isTransientUnixDialErr(err) {
			return nil, err
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return nil, err
		}
		wait := backoff
		if wait > remaining {
			wait = remaining
		}
		timer := time.NewTimer(wait)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
		backoff *= 2
		if backoff > maxDialRetryBackoff {
			backoff = maxDialRetryBackoff
		}
	}
}

func newCLIClient(sockPath, token string, asJSON bool) *cliClient {
	maxWait := dialRetryMaxWait()
	return &cliClient{
		sockPath: sockPath,
		token:    token,
		asJSON:   asJSON,
		hc: &http.Client{
			Timeout: 10 * time.Minute,
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return dialUnixWithRetry(ctx, sockPath, maxWait)
				},
			},
		},
	}
}

func (c *cliClient) doJSON(method, path string, body any) ([]byte, error) {
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, "http://unix"+path, rdr)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("connect to agent-server socket (%s): %w", c.sockPath, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		var errObj struct {
			Code  string `json:"code"`
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errObj) == nil && errObj.Error != "" {
			if errObj.Code != "" {
				return nil, fmt.Errorf("%s: %s", errObj.Code, errObj.Error)
			}
			return nil, fmt.Errorf("%s", errObj.Error)
		}
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return raw, nil
}

func printRawJSON(raw []byte) {
	var buf bytes.Buffer
	if json.Indent(&buf, raw, "", "  ") == nil {
		fmt.Println(buf.String())
		return
	}
	fmt.Println(string(raw))
}
