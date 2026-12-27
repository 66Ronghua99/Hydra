package broker

import (
	"bytes"
	"encoding/json"
	"strconv"
)

func hasNonNullID(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

func canonicalJSONID(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	// JSON string: unmarshal + marshal normalizes escape sequences.
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err == nil {
			if norm, err := json.Marshal(s); err == nil {
				return string(norm)
			}
		}
	}
	// JSON integer: normalize formatting.
	if n, ok := parseInt64JSON(trimmed); ok {
		return strconv.FormatInt(n, 10)
	}
	var compacted bytes.Buffer
	if err := json.Compact(&compacted, trimmed); err == nil {
		return compacted.String()
	}
	return string(trimmed)
}

func parseInt64JSON(raw json.RawMessage) (int64, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] == '"' {
		return 0, false
	}
	n, err := strconv.ParseInt(string(trimmed), 10, 64)
	if err != nil {
		return 0, false
	}
	return n, true
}

type scannedFrameHeader struct {
	idRaw        []byte
	methodRaw    []byte
	hasMethod    bool
	typeRaw      []byte
	hasType      bool
	requestIDRaw []byte
	hasRequestID bool
}

func skipJSONWS(data []byte, i int) int {
	for i < len(data) {
		switch data[i] {
		case ' ', '\t', '\r', '\n':
			i++
		default:
			return i
		}
	}
	return i
}

func scanJSONString(data []byte, i int) (start, end, next int, hasEscape, ok bool) {
	n := len(data)
	if i >= n || data[i] != '"' {
		return 0, 0, i, false, false
	}
	i++
	start = i
	for i < n {
		c := data[i]
		if c == '"' {
			return start, i, i + 1, hasEscape, true
		}
		if c == '\\' {
			hasEscape = true
			i += 2
			if i > n {
				return 0, 0, i, true, false
			}
			continue
		}
		if c < 0x20 {
			return 0, 0, i, hasEscape, false
		}
		i++
	}
	return 0, 0, i, hasEscape, false
}

func skipJSONValue(data []byte, i int) (valStart, valEnd, next int, ok bool) {
	n := len(data)
	i = skipJSONWS(data, i)
	if i >= n {
		return 0, 0, i, false
	}
	valStart = i
	switch data[i] {
	case '"':
		_, _, nextIdx, _, sok := scanJSONString(data, i)
		if !sok {
			return 0, 0, nextIdx, false
		}
		return valStart, nextIdx, nextIdx, true
	case '{', '[':
		depth := 0
		inStr := false
		for i < n {
			c := data[i]
			if inStr {
				if c == '\\' {
					i += 2
					if i > n {
						return 0, 0, i, false
					}
					continue
				}
				if c == '"' {
					inStr = false
				}
				i++
				continue
			}
			if c == '"' {
				inStr = true
			} else if c == '{' || c == '[' {
				depth++
			} else if c == '}' || c == ']' {
				depth--
				if depth == 0 {
					i++
					return valStart, i, i, true
				}
			}
			i++
		}
		return 0, 0, i, false
	default:
		for i < n {
			c := data[i]
			if c == ',' || c == '}' || c == ']' || c == ' ' || c == '\t' || c == '\r' || c == '\n' {
				break
			}
			i++
		}
		if i == valStart {
			return 0, 0, i, false
		}
		return valStart, i, i, true
	}
}

func scanOptionalStringField(data []byte, i int) (val []byte, hasVal bool, next int, valid bool, fallback bool) {
	n := len(data)
	if i < n && data[i] == '"' {
		vs, ve, nextVal, esc, ok := scanJSONString(data, i)
		if !ok {
			return nil, false, nextVal, false, false
		}
		if esc {
			return nil, false, nextVal, false, true
		}
		return data[vs:ve], true, nextVal, true, false
	}
	_, _, nextVal, ok := skipJSONValue(data, i)
	if !ok {
		return nil, false, nextVal, false, false
	}
	// Last-key-wins semantics (RFC 8259 / encoding/json): a subsequent non-string
	// value (e.g. null) clears any earlier string value.
	return nil, false, nextVal, true, false
}

// scanFrameHeaderFast extracts top-level "id", "method", "type", and "request_id"
// slices from a single JSON object in one zero-allocation pass. Returns fallback=true
// if the object contains escaped keys or escaped string values so callers can fall
// back to json.Unmarshal.
func scanFrameHeaderFast(data []byte) (hdr scannedFrameHeader, valid bool, fallback bool) {
	n := len(data)
	i := skipJSONWS(data, 0)
	if i >= n || data[i] != '{' {
		return scannedFrameHeader{}, false, false
	}
	i = skipJSONWS(data, i+1)
	if i < n && data[i] == '}' {
		i = skipJSONWS(data, i+1)
		return scannedFrameHeader{}, i == n, false
	}

	for {
		i = skipJSONWS(data, i)
		ks, ke, nextI, kEsc, kok := scanJSONString(data, i)
		if !kok {
			return scannedFrameHeader{}, false, false
		}
		if kEsc {
			return scannedFrameHeader{}, false, true
		}
		key := data[ks:ke]
		i = skipJSONWS(data, nextI)
		if i >= n || data[i] != ':' {
			return scannedFrameHeader{}, false, false
		}
		i = skipJSONWS(data, i+1)

		switch string(key) {
		case "method":
			val, hasVal, nextVal, ok, fb := scanOptionalStringField(data, i)
			if fb {
				return scannedFrameHeader{}, false, true
			}
			if !ok {
				return scannedFrameHeader{}, false, false
			}
			hdr.methodRaw = val
			hdr.hasMethod = hasVal
			i = nextVal
		case "type":
			val, hasVal, nextVal, ok, fb := scanOptionalStringField(data, i)
			if fb {
				return scannedFrameHeader{}, false, true
			}
			if !ok {
				return scannedFrameHeader{}, false, false
			}
			hdr.typeRaw = val
			hdr.hasType = hasVal
			i = nextVal
		case "request_id":
			val, hasVal, nextVal, ok, fb := scanOptionalStringField(data, i)
			if fb {
				return scannedFrameHeader{}, false, true
			}
			if !ok {
				return scannedFrameHeader{}, false, false
			}
			hdr.requestIDRaw = val
			hdr.hasRequestID = hasVal
			i = nextVal
		case "id":
			vs, ve, nextVal, vok := skipJSONValue(data, i)
			if !vok {
				return scannedFrameHeader{}, false, false
			}
			hdr.idRaw = data[vs:ve]
			i = nextVal
		default:
			_, _, nextVal, vok := skipJSONValue(data, i)
			if !vok {
				return scannedFrameHeader{}, false, false
			}
			i = nextVal
		}

		i = skipJSONWS(data, i)
		if i >= n {
			return scannedFrameHeader{}, false, false
		}
		if data[i] == ',' {
			i++
			continue
		}
		if data[i] == '}' {
			i = skipJSONWS(data, i+1)
			return hdr, i == n, false
		}
		return scannedFrameHeader{}, false, false
	}
}
