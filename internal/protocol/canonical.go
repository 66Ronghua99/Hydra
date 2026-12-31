package protocol

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

const maxCanonicalJSONDepth = 64

// CanonicalPayloadBytes parses raw JSON using a strict decoder that rejects
// duplicate object keys at any nesting depth and returns deterministic UTF-8
// canonical JSON bytes (or "null" when empty/whitespace-only).
func CanonicalPayloadBytes(raw json.RawMessage) ([]byte, error) {
	if !utf8.Valid(raw) {
		return nil, fmt.Errorf("canonical payload must be valid UTF-8")
	}
	payloadVal, err := parseStrictJSONPayload(raw)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	if err := writeCanonicalJSON(&buf, payloadVal); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// CanonicalWriteBytes produces deterministic UTF-8 JSON bytes over a SignedWriteEnvelope
// excluding OwnerSig, with all nested JSON object keys sorted lexicographically.
func CanonicalWriteBytes(env SignedWriteEnvelope) ([]byte, error) {
	if env.ReqID == "" || env.MachineID == "" || env.Action == "" || env.Nonce == "" || env.IssuedAt == 0 {
		return nil, fmt.Errorf("missing required fields in signed write envelope")
	}
	if !utf8.ValidString(env.ReqID) || !utf8.ValidString(env.MachineID) || !utf8.ValidString(env.Action) || !utf8.ValidString(env.Nonce) || !utf8.Valid(env.Payload) {
		return nil, fmt.Errorf("signed write envelope fields and payload must be valid UTF-8")
	}
	payloadVal, err := parseStrictJSONPayload(env.Payload)
	if err != nil {
		return nil, err
	}
	obj := map[string]any{
		"action":     env.Action,
		"issued_at":  env.IssuedAt,
		"machine_id": env.MachineID,
		"nonce":      env.Nonce,
		"payload":    payloadVal,
		"req_id":     env.ReqID,
	}
	var buf bytes.Buffer
	if err := writeCanonicalJSON(&buf, obj); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func parseStrictJSONPayload(raw json.RawMessage) (any, error) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	val, err := decodeStrictJSON(dec, 0)
	if err != nil {
		return nil, fmt.Errorf("decode payload: %w", err)
	}
	if _, err := dec.Token(); err != io.EOF {
		if err != nil {
			return nil, fmt.Errorf("decode payload: trailing token: %w", err)
		}
		return nil, fmt.Errorf("decode payload: unexpected trailing token")
	}
	return val, nil
}

func decodeStrictJSON(dec *json.Decoder, depth int) (any, error) {
	if depth > maxCanonicalJSONDepth {
		return nil, fmt.Errorf("maximum JSON nesting depth (%d) exceeded", maxCanonicalJSONDepth)
	}
	tok, err := dec.Token()
	if err != nil {
		return nil, err
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			obj := make(map[string]any)
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return nil, err
				}
				key, ok := keyTok.(string)
				if !ok {
					return nil, fmt.Errorf("expected object key string, got %T", keyTok)
				}
				if _, dup := obj[key]; dup {
					return nil, fmt.Errorf("duplicate JSON object key %q", key)
				}
				val, err := decodeStrictJSON(dec, depth+1)
				if err != nil {
					return nil, err
				}
				obj[key] = val
			}
			endTok, err := dec.Token()
			if err != nil {
				return nil, err
			}
			if endDelim, ok := endTok.(json.Delim); !ok || endDelim != '}' {
				return nil, fmt.Errorf("expected closing object delimiter '}', got %v", endTok)
			}
			return obj, nil
		case '[':
			arr := make([]any, 0)
			for dec.More() {
				elem, err := decodeStrictJSON(dec, depth+1)
				if err != nil {
					return nil, err
				}
				arr = append(arr, elem)
			}
			endTok, err := dec.Token()
			if err != nil {
				return nil, err
			}
			if endDelim, ok := endTok.(json.Delim); !ok || endDelim != ']' {
				return nil, fmt.Errorf("expected closing array delimiter ']', got %v", endTok)
			}
			return arr, nil
		default:
			return nil, fmt.Errorf("unexpected JSON delimiter %q", t)
		}
	case nil, bool, string, json.Number, float64:
		return t, nil
	default:
		return nil, fmt.Errorf("unexpected JSON token type %T", tok)
	}
}

func writeCanonicalJSON(buf *bytes.Buffer, v any) error {
	switch val := v.(type) {
	case nil:
		buf.WriteString("null")
		return nil
	case bool:
		if val {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
		return nil
	case string:
		writeCanonicalString(buf, val)
		return nil
	case int64:
		buf.WriteString(strconv.FormatInt(val, 10))
		return nil
	case json.Number:
		return writeCanonicalNumber(buf, val)
	case float64:
		return writeCanonicalFloat(buf, val)
	case map[string]any:
		keys := make([]string, 0, len(val))
		for k := range val {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool {
			return lessUTF16(keys[i], keys[j])
		})
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeCanonicalString(buf, k)
			buf.WriteByte(':')
			if err := writeCanonicalJSON(buf, val[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
		return nil
	case []any:
		buf.WriteByte('[')
		for i, elem := range val {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonicalJSON(buf, elem); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
		return nil
	default:
		return fmt.Errorf("unsupported canonical JSON value type %T", v)
	}
}

const hexDigits = "0123456789abcdef"

// writeCanonicalString encodes s as a JSON string matching JavaScript's
// JSON.stringify / RFC 8785 Section 3.2.2.2 byte-for-byte.
func writeCanonicalString(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			if r < 0x20 {
				buf.WriteString(`\u00`)
				buf.WriteByte(hexDigits[r>>4])
				buf.WriteByte(hexDigits[r&0x0f])
			} else {
				buf.WriteRune(r)
			}
		}
	}
	buf.WriteByte('"')
}

// writeCanonicalNumber parses a json.Number as IEEE 754 binary64 and writes it
// using ES6 Number::toString / RFC 8785 Section 3.2.2.3 canonical formatting.
func writeCanonicalNumber(buf *bytes.Buffer, n json.Number) error {
	f, err := strconv.ParseFloat(n.String(), 64)
	if err != nil {
		return fmt.Errorf("invalid canonical JSON number %q: %w", n.String(), err)
	}
	return writeCanonicalFloat(buf, f)
}

func writeCanonicalFloat(buf *bytes.Buffer, f float64) error {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return fmt.Errorf("non-finite canonical JSON number: %v", f)
	}
	if f == 0 {
		buf.WriteByte('0')
		return nil
	}
	if f < 0 {
		buf.WriteByte('-')
		f = -f
	}

	// FormatFloat('e', -1, 64) produces shortest round-trip significant digits
	// (matching ECMA-262 6.1.6.1.20 Number::toString / RFC 8785 Section 3.2.2.3).
	s := strconv.FormatFloat(f, 'e', -1, 64)
	eIdx := strings.IndexByte(s, 'e')
	if eIdx < 0 {
		return fmt.Errorf("unexpected formatted float %q", s)
	}
	mantissa := s[:eIdx]
	exp, err := strconv.Atoi(s[eIdx+1:])
	if err != nil {
		return fmt.Errorf("parse formatted float exponent %q: %w", s, err)
	}

	digits := mantissa
	if len(mantissa) > 1 && mantissa[1] == '.' {
		digits = mantissa[:1] + mantissa[2:]
	}

	k := len(digits)
	n := exp + 1 // Number of digits before the decimal point.

	switch {
	case k <= n && n <= 21:
		buf.WriteString(digits)
		for i := 0; i < n-k; i++ {
			buf.WriteByte('0')
		}
	case 0 < n && n <= 21:
		buf.WriteString(digits[:n])
		buf.WriteByte('.')
		buf.WriteString(digits[n:])
	case -6 < n && n <= 0:
		buf.WriteString("0.")
		for i := 0; i < -n; i++ {
			buf.WriteByte('0')
		}
		buf.WriteString(digits)
	default:
		buf.WriteByte(digits[0])
		if k > 1 {
			buf.WriteByte('.')
			buf.WriteString(digits[1:])
		}
		buf.WriteByte('e')
		if exp >= 0 {
			buf.WriteByte('+')
		}
		buf.WriteString(strconv.Itoa(exp))
	}
	return nil
}

// lessUTF16 compares two strings in UTF-16 code unit order (RFC 8785 / JS Array.prototype.sort).
func lessUTF16(a, b string) bool {
	ua := utf16.Encode([]rune(a))
	ub := utf16.Encode([]rune(b))
	n := len(ua)
	if len(ub) < n {
		n = len(ub)
	}
	for i := 0; i < n; i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}
