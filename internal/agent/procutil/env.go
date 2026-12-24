package procutil

import (
	"runtime"
	"strings"
)

// EnvKeyEqual compares two environment variable names using OS semantics
// (case-insensitive on Windows, case-sensitive on Unix).
func EnvKeyEqual(a, b string) bool {
	return envKeyEqual(a, b, runtime.GOOS == "windows")
}

func envKeyEqual(a, b string, caseInsensitive bool) bool {
	if caseInsensitive {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func envKeyNorm(k string, caseInsensitive bool) string {
	if caseInsensitive {
		return strings.ToUpper(k)
	}
	return k
}

// LookupEnv searches entries ("KEY=VALUE") for key using OS key-casing rules,
// returning the last matching value if present.
func LookupEnv(entries []string, key string) (string, bool) {
	return LookupEnvWithCase(entries, key, runtime.GOOS == "windows")
}

// LookupEnvWithCase searches entries for key with explicit case-sensitivity control.
func LookupEnvWithCase(entries []string, key string, caseInsensitive bool) (string, bool) {
	if key == "" {
		return "", false
	}
	var val string
	found := false
	for _, kv := range entries {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		if envKeyEqual(kv[:idx], key, caseInsensitive) {
			val = kv[idx+1:]
			found = true
		}
	}
	return val, found
}

// MergeEnv merges override KEY=VALUE entries onto base without duplicate keys,
// matching keys case-insensitively on Windows and case-sensitively on Unix.
func MergeEnv(base, overrides []string) []string {
	return MergeEnvWithCase(base, overrides, runtime.GOOS == "windows")
}

// MergeEnvWithCase merges overrides onto base with explicit case-sensitivity control.
func MergeEnvWithCase(base, overrides []string, caseInsensitive bool) []string {
	result := make([]string, 0, len(base)+len(overrides))
	indexByKey := make(map[string]int, len(base)+len(overrides))
	apply := func(entries []string) {
		for _, kv := range entries {
			idx := strings.IndexByte(kv, '=')
			if idx <= 0 {
				continue
			}
			norm := envKeyNorm(kv[:idx], caseInsensitive)
			if pos, exists := indexByKey[norm]; exists {
				result[pos] = kv
			} else {
				indexByKey[norm] = len(result)
				result = append(result, kv)
			}
		}
	}
	apply(base)
	apply(overrides)
	return result
}

// StripEnvKeys returns a copy of entries with any matching keys removed using OS
// key-casing rules (case-insensitive on Windows so e.g. "hydra_password" and
// "HYDRA_PASSWORD" are both stripped).
func StripEnvKeys(entries []string, keys ...string) []string {
	return StripEnvKeysWithCase(entries, runtime.GOOS == "windows", keys...)
}

// StripEnvKeysWithCase removes matching keys with explicit case-sensitivity control.
func StripEnvKeysWithCase(entries []string, caseInsensitive bool, keys ...string) []string {
	if len(entries) == 0 || len(keys) == 0 {
		return append([]string(nil), entries...)
	}
	deny := make(map[string]struct{}, len(keys))
	for _, k := range keys {
		if trimmed := strings.TrimSpace(k); trimmed != "" {
			deny[envKeyNorm(trimmed, caseInsensitive)] = struct{}{}
		}
	}
	out := make([]string, 0, len(entries))
	for _, kv := range entries {
		idx := strings.IndexByte(kv, '=')
		if idx > 0 {
			if _, drop := deny[envKeyNorm(kv[:idx], caseInsensitive)]; drop {
				continue
			}
		}
		out = append(out, kv)
	}
	return out
}
