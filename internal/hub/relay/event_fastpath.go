package relay

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"unicode/utf8"
)

type parsedAgentEventHeader struct {
	action         string
	machineID      string
	machineIDCount int
	payload        json.RawMessage
}

// parseAgentEventFrameFast validates raw as RFC 8259 JSON and extracts top-level
// fields for FrameTypeEvent without copying or re-encoding large Payload objects.
// Returns (_, false) for non-event frames, frames carrying notification metadata,
// or frames with escaped header strings so callers cleanly fall back to json.Unmarshal.
func parseAgentEventFrameFast(raw []byte) (parsedAgentEventHeader, bool) {
	if !json.Valid(raw) {
		return parsedAgentEventHeader{}, false
	}
	n := len(raw)
	i := skipWS(raw, 0)
	if i >= n || raw[i] != '{' {
		return parsedAgentEventHeader{}, false
	}
	i++

	var (
		out          parsedAgentEventHeader
		frameType    string
		typeCount    int
		actionCount  int
		payloadCount int
	)
	for {
		i = skipWS(raw, i)
		if i >= n {
			return parsedAgentEventHeader{}, false
		}
		if raw[i] == '}' {
			break
		}
		if raw[i] != '"' {
			return parsedAgentEventHeader{}, false
		}
		kStart, kEnd, kEsc, ok := scanJSONStringSpan(raw, i)
		if !ok || kEsc {
			return parsedAgentEventHeader{}, false
		}
		keyBytes := raw[kStart:kEnd]
		i = skipWS(raw, kEnd+1)
		if i >= n || raw[i] != ':' {
			return parsedAgentEventHeader{}, false
		}
		i = skipWS(raw, i+1)
		vStart := i
		vEnd, ok := skipJSONValue(raw, i)
		if !ok {
			return parsedAgentEventHeader{}, false
		}
		switch string(keyBytes) {
		case "type":
			typeCount++
			if raw[vStart] != '"' {
				return parsedAgentEventHeader{}, false
			}
			sStart, sEnd, sEsc, sOK := scanJSONStringSpan(raw, vStart)
			if !sOK || sEsc {
				return parsedAgentEventHeader{}, false
			}
			frameType = string(raw[sStart:sEnd])
			if frameType != "event" {
				return parsedAgentEventHeader{}, false
			}
		case "action":
			actionCount++
			if raw[vStart] != '"' {
				return parsedAgentEventHeader{}, false
			}
			sStart, sEnd, sEsc, sOK := scanJSONStringSpan(raw, vStart)
			if !sOK || sEsc {
				return parsedAgentEventHeader{}, false
			}
			out.action = string(raw[sStart:sEnd])
		case "machine_id":
			out.machineIDCount++
			if raw[vStart] == '"' {
				sStart, sEnd, sEsc, sOK := scanJSONStringSpan(raw, vStart)
				if !sOK || sEsc {
					return parsedAgentEventHeader{}, false
				}
				out.machineID = string(raw[sStart:sEnd])
			} else {
				out.machineID = ""
			}
		case "payload":
			payloadCount++
			out.payload = raw[vStart:vEnd]
		default:
			return parsedAgentEventHeader{}, false
		}
		i = skipWS(raw, vEnd)
		if i >= n {
			return parsedAgentEventHeader{}, false
		}
		if raw[i] == ',' {
			i++
			continue
		}
		if raw[i] == '}' {
			break
		}
		return parsedAgentEventHeader{}, false
	}
	if typeCount != 1 || frameType != "event" || actionCount > 1 || payloadCount > 1 {
		return parsedAgentEventHeader{}, false
	}
	return out, true
}

func skipWS(b []byte, i int) int {
	for i < len(b) {
		switch b[i] {
		case ' ', '\t', '\n', '\r':
			i++
		default:
			return i
		}
	}
	return i
}

func scanJSONStringSpan(raw []byte, i int) (int, int, bool, bool) {
	n := len(raw)
	if i >= n || raw[i] != '"' {
		return 0, 0, false, false
	}
	i++
	start := i
	escaped := false
	for i < n {
		c := raw[i]
		if c == '\\' {
			escaped = true
			i += 2
			continue
		}
		if c == '"' {
			return start, i, escaped, true
		}
		i++
	}
	return 0, 0, false, false
}

func skipJSONValue(raw []byte, i int) (int, bool) {
	n := len(raw)
	if i >= n {
		return 0, false
	}
	switch raw[i] {
	case '"':
		_, end, _, ok := scanJSONStringSpan(raw, i)
		if !ok {
			return 0, false
		}
		return end + 1, true
	case '{', '[':
		depth := 0
		for i < n {
			c := raw[i]
			switch c {
			case '"':
				i++
				for i < n {
					q := bytes.IndexByte(raw[i:], '"')
					if q < 0 {
						return 0, false
					}
					bs := bytes.IndexByte(raw[i:i+q], '\\')
					if bs < 0 {
						i += q + 1
						break
					}
					i += bs + 2
				}
				continue
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					return i + 1, true
				}
			}
			i++
		}
		return 0, false
	default:
		for i < n {
			switch raw[i] {
			case ',', '}', ']', ' ', '\t', '\n', '\r':
				return i, true
			}
			i++
		}
		return n, true
	}
}

// buildEventWireBytes builds an immutable JSON FrameTypeEvent WireFrame byte slice
// in a single exact-sized allocation without reflection or re-scanning payload.
func buildEventWireBytes(action, machineID string, payload json.RawMessage) []byte {
	trimmedPayload := bytes.TrimSpace(payload)
	size := 24 + len(action) + len(machineID) + len(trimmedPayload) + 32
	b := make([]byte, 0, size)
	b = append(b, `{"type":"event"`...)
	if action != "" {
		b = append(b, `,"action":`...)
		b = appendJSONStringNoEscape(b, action)
	}
	if machineID != "" {
		b = append(b, `,"machine_id":`...)
		b = appendJSONStringNoEscape(b, machineID)
	}
	if len(trimmedPayload) > 0 {
		b = append(b, `,"payload":`...)
		b = append(b, trimmedPayload...)
	}
	b = append(b, '}')
	return b
}

func appendJSONStringNoEscape(dst []byte, s string) []byte {
	needsEscape := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c == '"' || c == '\\' {
			needsEscape = true
			break
		}
	}
	if !needsEscape {
		dst = append(dst, '"')
		dst = append(dst, s...)
		dst = append(dst, '"')
		return dst
	}
	encoded, err := marshalNoEscape(s)
	if err != nil {
		dst = append(dst, `""`...)
		return dst
	}
	return append(dst, encoded...)
}

func writeRelayError(w http.ResponseWriter, status int, msg string) {
	writeRelayJSON(w, status, map[string]string{"error": msg})
}

func writeRelayJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

func marshalNoEscape(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	b := buf.Bytes()
	if len(b) > 0 && b[len(b)-1] == '\n' {
		b = b[:len(b)-1]
	}
	return b, nil
}

func isValidMachineDisplayName(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	n := utf8.RuneCountInString(trimmed)
	if n < 1 || n > 64 {
		return false
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			return false
		}
	}
	return true
}

func truncateString(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	cut := 0
	for i := range s {
		if i > maxLen {
			break
		}
		cut = i
	}
	return s[:cut]
}

func sanitizeLogText(raw string, maxBytes int) string {
	if maxBytes <= 0 || raw == "" {
		return ""
	}
	var b strings.Builder
	prevSpace := true
	for _, r := range raw {
		switch {
		case r == '\r' || r == '\n' || r == '\t' || r == ' ':
			if !prevSpace {
				if b.Len()+1 > maxBytes {
					return strings.TrimRight(b.String(), " ")
				}
				b.WriteByte(' ')
				prevSpace = true
			}
		case r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f):
			continue
		default:
			rLen := utf8.RuneLen(r)
			if rLen < 0 {
				continue
			}
			if b.Len()+rLen > maxBytes {
				return strings.TrimRight(b.String(), " ")
			}
			b.WriteRune(r)
			prevSpace = false
		}
	}
	return strings.TrimRight(b.String(), " ")
}
