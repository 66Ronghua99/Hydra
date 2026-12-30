package tailscale

import (
	"strings"
	"testing"
)

func TestFindWindowsTailscaleBinaryPrecedenceAndGuards(t *testing.T) {
	env := map[string]string{
		"ProgramFiles":      `C:\Program Files`,
		"ProgramFiles(x86)": `C:\Program Files (x86)`,
		"PATH":              `\\attacker\share;relative\bin;C:\CustomBin`,
	}
	getenv := func(k string) string { return env[k] }

	// 1. Trusted Program Files takes precedence over PATH.
	var probed []string
	got, err := findWindowsTailscaleBinary("", getenv, func(p string) bool {
		probed = append(probed, p)
		return strings.EqualFold(p, `C:\Program Files\Tailscale\tailscale.exe`) ||
			strings.EqualFold(p, `C:\CustomBin\tailscale.exe`)
	})
	if err != nil {
		t.Fatalf("findWindowsTailscaleBinary: %v", err)
	}
	if got != `C:\Program Files\Tailscale\tailscale.exe` {
		t.Fatalf("got %q, want Program Files tailscale.exe", got)
	}

	// 2. Falls back to Program Files (x86), then absolute non-UNC PATH; never probes UNC or relative PATH.
	probed = nil
	got, err = findWindowsTailscaleBinary("", getenv, func(p string) bool {
		probed = append(probed, p)
		return strings.EqualFold(p, `C:\CustomBin\tailscale.exe`)
	})
	if err != nil {
		t.Fatalf("findWindowsTailscaleBinary fallback: %v", err)
	}
	if got != `C:\CustomBin\tailscale.exe` {
		t.Fatalf("got %q, want C:\\CustomBin\\tailscale.exe", got)
	}
	for _, p := range probed {
		if strings.HasPrefix(p, `\\`) || strings.HasPrefix(p, "relative") {
			t.Fatalf("unsafe PATH candidate was probed: %q", p)
		}
	}

	// 2b. Double-quoted Windows PATH segment resolves cleanly.
	quotedEnv := map[string]string{
		"PATH": `"C:\Custom Bin With Spaces";\\attacker\share`,
	}
	gotQuoted, err := findWindowsTailscaleBinary("", func(k string) string { return quotedEnv[k] }, func(p string) bool {
		return strings.EqualFold(p, `C:\Custom Bin With Spaces\tailscale.exe`)
	})
	if err != nil {
		t.Fatalf("findWindowsTailscaleBinary quoted PATH: %v", err)
	}
	if gotQuoted != `C:\Custom Bin With Spaces\tailscale.exe` {
		t.Fatalf("got %q, want quoted PATH tailscale.exe", gotQuoted)
	}

	// 2c. ProgramW6432 and LOCALAPPDATA fallback paths resolve cleanly.
	extraWinEnv := map[string]string{
		"ProgramFiles": `C:\Program Files (x86)`,
		"ProgramW6432": `C:\Program Files`,
		"LOCALAPPDATA": `C:\Users\Alice\AppData\Local`,
	}
	gotW64, err := findWindowsTailscaleBinary("", func(k string) string { return extraWinEnv[k] }, func(p string) bool {
		return strings.EqualFold(p, `C:\Program Files\Tailscale\tailscale.exe`)
	})
	if err != nil || gotW64 != `C:\Program Files\Tailscale\tailscale.exe` {
		t.Fatalf("ProgramW6432 lookup got (%q, %v)", gotW64, err)
	}
	gotLocal, err := findWindowsTailscaleBinary("", func(k string) string { return extraWinEnv[k] }, func(p string) bool {
		return strings.EqualFold(p, `C:\Users\Alice\AppData\Local\Tailscale\tailscale.exe`)
	})
	if err != nil || gotLocal != `C:\Users\Alice\AppData\Local\Tailscale\tailscale.exe` {
		t.Fatalf("LOCALAPPDATA lookup got (%q, %v)", gotLocal, err)
	}

	// 3. Explicit binary rejects .cmd, .bat, relative paths, UNC, and ADS BEFORE isExec.
	for _, bad := range []string{
		`C:\Program Files\Tailscale\tailscale.cmd`,
		`C:\Program Files\Tailscale\tailscale.bat`,
		`tailscale.exe`,
		`.\tailscale.exe`,
		`\\attacker\share\tailscale.exe`,
		`//attacker/share/tailscale.exe`,
		`\/attacker\share\tailscale.exe`,
		`C:\Program Files\Tailscale\tailscale.exe:$DATA`,
	} {
		called := false
		if _, err := findWindowsTailscaleBinary(bad, getenv, func(string) bool {
			called = true
			return true
		}); err == nil {
			t.Fatalf("expected explicit %q rejected", bad)
		}
		if called {
			t.Fatalf("isExec was called for unsafe explicit binary %q", bad)
		}
	}

	// 4. SanitizedSubprocessEnv strips secret env vars case-insensitively.
	sanitized := SanitizedSubprocessEnv([]string{
		"hydra_password=secret1",
		"Hydra_Run_Token=secret2",
		"HYDRA_ROOM_TOKEN=secret3",
		"KEEP_ME=ok",
	})
	if len(sanitized) != 1 || sanitized[0] != "KEEP_ME=ok" {
		t.Fatalf("unexpected sanitized env: %v", sanitized)
	}
}
