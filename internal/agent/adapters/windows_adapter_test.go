package adapters

import "testing"

func TestIsSameOrUnderForOSWindows(t *testing.T) {
	tests := []struct {
		name string
		path string
		root string
		want bool
	}{
		{"case-insensitive match", `C:\Users\Alice\Codes\Hydra`, `c:\users\alice\codes`, true},
		{"exact match mixed case", `C:\Users\Alice`, `c:\users\alice`, true},
		{"drive root C:\\ matches nested path", `C:\Users\Alice\Proj`, `C:\`, true},
		{"drive root lowercase matches uppercase", `C:\Users\Alice\Proj`, `c:/`, true},
		{"different drive rejected", `D:\Users\Alice\Proj`, `C:\`, false},
		{"sibling prefix rejected", `C:\Users\Alice2\Proj`, `C:\Users\Alice`, false},
		{"forward slash path under backslash root", `C:/Users/Alice/Proj`, `C:\Users\Alice`, true},
		{"dotdot escape rejected", `C:\Users\Alice\..\Bob`, `C:\Users\Alice`, false},
		{"dotdot escape to root rejected", `C:\Users\Alice\..\..\..`, `C:\Users\Alice`, false},
		{"dotdot staying under root allowed", `C:\Users\Alice\Proj\..\Sub`, `C:\Users\Alice`, true},
		{"redundant slashes and dot segments normalized", `C:\Users\\Alice\.\Proj\`, `c:/users/alice/`, true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := isSameOrUnderForOS(tc.path, tc.root, "windows"); got != tc.want {
				t.Fatalf("isSameOrUnderForOS(%q, %q, windows) = %v, want %v", tc.path, tc.root, got, tc.want)
			}
		})
	}
}
