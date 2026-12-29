package runtime

import (
	"strings"
	"testing"
)

func BenchmarkActiveTurnAppendDelta(b *testing.B) {
	chunk := strings.Repeat("a", 20)
	cases := []struct {
		name   string
		chunks int
	}{
		{name: "64KB_20BChunks", chunks: (64 * 1024) / len(chunk)},
		{name: "256KB_20BChunks", chunks: (256 * 1024) / len(chunk)},
	}
	for _, tc := range cases {
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				at := newActiveTurnState("turn-bench", 0)
				for j := 0; j < tc.chunks; j++ {
					at.appendDelta("seg-1", chunk, 1700000000)
				}
				_ = at.joinedMarkdown()
			}
		})
	}
}
