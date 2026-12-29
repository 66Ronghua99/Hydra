package broker

import (
	"bufio"
	"io"
	"net"
	"testing"
)

func BenchmarkTieredBufferSteadyState(b *testing.B) {
	line := []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-bench","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello streaming world 1234567890"}}}}`)
	buf := newTieredBuffer(DefaultRingMaxBytes, DefaultRingMaxFrames, DefaultMaxSingleRingBytes, DefaultCriticalMaxFrames, DefaultPendingMaxReqs)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		frame, ok := buf.AppendStdoutValidated(line)
		if !ok {
			b.Fatalf("AppendStdoutValidated rejected valid line")
		}
		if i%32 == 31 {
			buf.Ack(frame.Seq)
		}
	}
}

func BenchmarkBrokerStdoutPipeline(b *testing.B) {
	rawLine := []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-bench","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello streaming world 1234567890"}}}}`)
	procID := "agy:/Users/bench/.gemini/antigravity"
	buf := newTieredBuffer(DefaultRingMaxBytes, DefaultRingMaxFrames, DefaultMaxSingleRingBytes, DefaultCriticalMaxFrames, DefaultPendingMaxReqs)

	sConn, cConn := net.Pipe()
	defer sConn.Close()
	defer cConn.Close()

	bw := bufio.NewWriterSize(sConn, 64*1024)
	br := bufio.NewReaderSize(cConn, 64*1024)

	doneCh := make(chan error, 1)
	go func() {
		var scratch []byte
		procIntern := make(map[string]string, 4)
		for i := 0; i < b.N; i++ {
			msg, err := readWireFrameInto(br, &scratch, procIntern)
			if err != nil {
				doneCh <- err
				return
			}
			if msg.Type != msgTypeEventStdout || len(msg.fastLine) == 0 {
				doneCh <- io.ErrUnexpectedEOF
				return
			}
		}
		doneCh <- nil
	}()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		frame, ok := buf.AppendStdoutValidated(rawLine)
		if !ok {
			b.Fatalf("AppendStdoutValidated rejected valid line")
		}
		if err := writeFastStdoutFrame(bw, procID, frame.Seq, frame.Critical, frame.Line); err != nil {
			b.Fatalf("writeFastStdoutFrame: %v", err)
		}
		if i%32 == 31 || i == b.N-1 {
			if err := bw.Flush(); err != nil {
				b.Fatalf("bw.Flush: %v", err)
			}
			buf.Ack(frame.Seq)
		}
	}
	if err := <-doneCh; err != nil {
		b.Fatalf("reader failed: %v", err)
	}
}
