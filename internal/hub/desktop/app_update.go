package desktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/hub/peerclient"
)

const (
	maxDesktopControlRespBytes = 64 << 10 // 64 KiB
	maxDesktopUpdateReqBytes   = 4 << 10  // 4 KiB

	desktopControlStatusTimeout = 20 * time.Second
	desktopControlApplyTimeout  = 5 * time.Minute
)

// ControlClient talks to the local Tauri desktop-control loopback server
// described by `<desktop-control-file>` (0600 JSON `{ "addr", "token" }`).
type ControlClient struct {
	controlFilePath string
	statusClient    *http.Client
	applyClient     *http.Client
}

// NewControlClient creates a ControlClient bound to controlFilePath.
func NewControlClient(controlFilePath string) *ControlClient {
	mkClient := func(timeout time.Duration) *http.Client {
		tr := &http.Transport{
			Proxy:                 nil, // Never proxy loopback control bridge traffic.
			DisableKeepAlives:     true,
			ResponseHeaderTimeout: timeout,
		}
		return &http.Client{
			Transport: tr,
			Timeout:   timeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
	}
	return &ControlClient{
		controlFilePath: strings.TrimSpace(controlFilePath),
		statusClient:    mkClient(desktopControlStatusTimeout),
		applyClient:     mkClient(desktopControlApplyTimeout),
	}
}

// SetDesktopControlClient wires the optional local Tauri desktop-control bridge
// into the desktop-local Handler.
func (h *Handler) SetDesktopControlClient(c *ControlClient) {
	h.controlClient = c
}

func normalizeDesktopUpdateChannel(raw string) (string, bool) {
	ch := strings.ToLower(strings.TrimSpace(raw))
	if ch == "" {
		return "release", true
	}
	switch ch {
	case "release", "dev", "auto":
		return ch, true
	default:
		return "", false
	}
}

func (c *ControlClient) doJSON(
	ctx context.Context,
	client *http.Client,
	method string,
	reqPath string,
	body []byte,
) (int, []byte, error) {
	if c == nil || c.controlFilePath == "" {
		return 0, nil, os.ErrNotExist
	}
	addr, token, err := peerclient.ReadLoopbackBearerTokenFile(c.controlFilePath)
	if err != nil {
		return 0, nil, err
	}
	var bodyReader io.Reader
	if len(body) > 0 {
		bodyReader = bytes.NewReader(body)
	}
	targetURL := "http://" + addr + reqPath
	req, err := http.NewRequestWithContext(ctx, method, targetURL, bodyReader)
	if err != nil {
		return 0, nil, err
	}
	req.Host = addr
	req.Header.Set("Authorization", "Bearer "+token)
	if len(body) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}

	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, maxDesktopControlRespBytes+1))
	if err != nil {
		return 0, nil, err
	}
	if len(rawResp) > maxDesktopControlRespBytes {
		return 0, nil, fmt.Errorf("desktop control response exceeded size limit")
	}
	return resp.StatusCode, rawResp, nil
}

func (h *Handler) handleDesktopAppUpdateStatus(w http.ResponseWriter, r *http.Request) {
	channel, ok := normalizeDesktopUpdateChannel(r.URL.Query().Get("channel"))
	if !ok {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_INVALID_CHANNEL", "invalid channel (expected release, dev, or auto)")
		return
	}
	if h.controlClient == nil {
		writeDesktopJSON(w, http.StatusOK, map[string]any{"available": false})
		return
	}

	reqPath := "/desktop-update/status?channel=" + url.QueryEscape(channel)
	statusCode, rawResp, err := h.controlClient.doJSON(
		r.Context(),
		h.controlClient.statusClient,
		http.MethodGet,
		reqPath,
		nil,
	)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeDesktopJSON(w, http.StatusOK, map[string]any{"available": false})
			return
		}
		writeDesktopCodeError(w, http.StatusBadGateway, "ERR_DESKTOP_CONTROL_UNREACHABLE", err.Error())
		return
	}

	forwardDesktopControlJSON(w, statusCode, rawResp)
}

func (h *Handler) handleDesktopAppUpdateApply(w http.ResponseWriter, r *http.Request) {
	if !h.requireSameOrigin(w, r) {
		return
	}
	var req struct {
		Channel string `json:"channel"`
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, maxDesktopUpdateReqBytes+1))
	if err != nil || len(rawBody) > maxDesktopUpdateReqBytes {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_BAD_REQUEST", "invalid request body")
		return
	}
	if len(bytes.TrimSpace(rawBody)) > 0 {
		if err := json.Unmarshal(rawBody, &req); err != nil {
			writeDesktopCodeError(w, http.StatusBadRequest, "ERR_BAD_REQUEST", "invalid JSON request body")
			return
		}
	}
	channel, ok := normalizeDesktopUpdateChannel(req.Channel)
	if !ok {
		writeDesktopCodeError(w, http.StatusBadRequest, "ERR_INVALID_CHANNEL", "invalid channel (expected release, dev, or auto)")
		return
	}
	if h.controlClient == nil {
		writeDesktopCodeError(w, http.StatusServiceUnavailable, "ERR_DESKTOP_CONTROL_UNAVAILABLE", "desktop app update bridge is not available")
		return
	}

	payload, _ := json.Marshal(map[string]string{"channel": channel})
	statusCode, rawResp, err := h.controlClient.doJSON(
		r.Context(),
		h.controlClient.applyClient,
		http.MethodPost,
		"/desktop-update/apply",
		payload,
	)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeDesktopCodeError(w, http.StatusServiceUnavailable, "ERR_DESKTOP_CONTROL_UNAVAILABLE", "desktop app update bridge is not available")
			return
		}
		writeDesktopCodeError(w, http.StatusBadGateway, "ERR_DESKTOP_CONTROL_UNREACHABLE", err.Error())
		return
	}

	forwardDesktopControlJSON(w, statusCode, rawResp)
}

func forwardDesktopControlJSON(w http.ResponseWriter, statusCode int, rawResp []byte) {
	if statusCode < 200 || statusCode >= 600 {
		writeDesktopCodeError(w, http.StatusBadGateway, "ERR_DESKTOP_CONTROL_INVALID", "invalid desktop control status")
		return
	}
	var parsed any
	if err := json.Unmarshal(rawResp, &parsed); err != nil {
		writeDesktopCodeError(w, http.StatusBadGateway, "ERR_DESKTOP_CONTROL_INVALID", "invalid JSON from desktop control bridge")
		return
	}
	writeDesktopJSON(w, statusCode, parsed)
}
