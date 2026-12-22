package broker

import (
	"bytes"
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	defaultCriticalMaxBytes = 4 * 1024 * 1024
	defaultPendingMaxBytes  = 2 * 1024 * 1024
)

type jsonRPCHeader struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
}

type jsonRPCParamsPeek struct {
	Params json.RawMessage `json:"params"`
}

type pendingReqEntry struct {
	key   string
	seq   uint64
	bytes int
	req   PendingServerRequest
}

// frameRing is a true circular ring buffer for BufferedFrame items with zero
// backing-array drift under continuous push + pop/ack streaming workloads.
type frameRing struct {
	items []BufferedFrame
	head  int
	count int
	bytes int
}

func (r *frameRing) len() int { return r.count }

func (r *frameRing) at(i int) BufferedFrame {
	return r.items[(r.head+i)%len(r.items)]
}

func (r *frameRing) push(f BufferedFrame, maxCap int) {
	if r.count == len(r.items) {
		newCap := len(r.items) * 2
		if newCap < 16 {
			newCap = 16
		}
		if maxCap > 0 && newCap > maxCap {
			// Allow 1 extra slot transiently when push precedes evict.
			newCap = maxCap + 1
		}
		if newCap <= r.count {
			newCap = r.count + 1
		}
		next := make([]BufferedFrame, newCap)
		if r.count > 0 {
			first := len(r.items) - r.head
			if first > r.count {
				first = r.count
			}
			copy(next, r.items[r.head:r.head+first])
			if first < r.count {
				copy(next[first:], r.items[:r.count-first])
			}
		}
		r.items = next
		r.head = 0
	}
	tail := (r.head + r.count) % len(r.items)
	r.items[tail] = f
	r.count++
	r.bytes += len(f.Line)
}

func (r *frameRing) popFront() BufferedFrame {
	evicted := r.items[r.head]
	r.items[r.head] = BufferedFrame{}
	r.head++
	if r.head == len(r.items) {
		r.head = 0
	}
	r.count--
	r.bytes -= len(evicted.Line)
	if r.count == 0 {
		r.head = 0
		r.bytes = 0
	} else if r.bytes < 0 {
		r.bytes = 0
	}
	return evicted
}

// tieredBuffer maintains a strictly bounded circular streaming ring buffer alongside
// dedicated retention queues for critical JSON-RPC responses/lifecycle events
// and unanswered server-initiated requests.
type tieredBuffer struct {
	mu sync.Mutex

	ringMaxBytes       int
	ringMaxFrames      int
	maxSingleRingBytes int
	criticalMaxFrames  int
	criticalMaxBytes   int
	pendingMaxReqs     int
	pendingMaxBytes    int

	nextSeq       uint64
	ring          frameRing
	critical      frameRing
	criticalBytes int
	criticalSeqs  map[uint64]struct{}
	pendingOrder  []string
	pendingByKey  map[string]*pendingReqEntry
	pendingBytes  int
	pendingSeqs   map[uint64]struct{}
	droppedFrames uint64

	nextRPCIDFloor int64
}

func newTieredBuffer(ringMaxBytes, ringMaxFrames, maxSingleRingBytes, criticalMaxFrames, pendingMaxReqs int) *tieredBuffer {
	if ringMaxBytes <= 0 {
		ringMaxBytes = DefaultRingMaxBytes
	}
	if ringMaxFrames <= 0 {
		ringMaxFrames = DefaultRingMaxFrames
	}
	if maxSingleRingBytes <= 0 {
		maxSingleRingBytes = DefaultMaxSingleRingBytes
	}
	if criticalMaxFrames <= 0 {
		criticalMaxFrames = DefaultCriticalMaxFrames
	}
	if pendingMaxReqs <= 0 {
		pendingMaxReqs = DefaultPendingMaxReqs
	}
	return &tieredBuffer{
		ringMaxBytes:       ringMaxBytes,
		ringMaxFrames:      ringMaxFrames,
		maxSingleRingBytes: maxSingleRingBytes,
		criticalMaxFrames:  criticalMaxFrames,
		criticalMaxBytes:   defaultCriticalMaxBytes,
		pendingMaxReqs:     pendingMaxReqs,
		pendingMaxBytes:    defaultPendingMaxBytes,
		criticalSeqs:       make(map[uint64]struct{}),
		pendingByKey:       make(map[string]*pendingReqEntry),
		pendingSeqs:        make(map[uint64]struct{}),
	}
}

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

func isTurnLifecycleMethod(method string) bool {
	switch method {
	case "turn/started", "turn/completed", "turn/failed", "thread/status/changed":
		return true
	default:
		return false
	}
}

func isTurnLifecycleMethodBytes(method []byte) bool {
	switch string(method) {
	case "turn/started", "turn/completed", "turn/failed", "thread/status/changed":
		return true
	default:
		return false
	}
}

// scanJSONRPCHeaderFast extracts top-level "id" and "method" slices from a single
// JSON object in one zero-allocation pass. Returns fallback=true if the object contains
// escaped keys/method values or non-trivial syntax so callers can fall back to json.Unmarshal.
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

func scanJSONRPCHeaderFast(data []byte) (idRaw []byte, methodRaw []byte, hasMethod bool, valid bool, fallback bool) {
	n := len(data)
	i := skipJSONWS(data, 0)
	if i >= n || data[i] != '{' {
		return nil, nil, false, false, false
	}
	i = skipJSONWS(data, i+1)
	if i < n && data[i] == '}' {
		i = skipJSONWS(data, i+1)
		return nil, nil, false, i == n, false
	}

	for {
		i = skipJSONWS(data, i)
		ks, ke, nextI, kEsc, kok := scanJSONString(data, i)
		if !kok {
			return nil, nil, false, false, false
		}
		if kEsc {
			return nil, nil, false, false, true
		}
		key := data[ks:ke]
		i = skipJSONWS(data, nextI)
		if i >= n || data[i] != ':' {
			return nil, nil, false, false, false
		}
		i = skipJSONWS(data, i+1)
		if len(key) == 6 && string(key) == "method" {
			if i < n && data[i] == '"' {
				ms, me, nextVal, mEsc, mok := scanJSONString(data, i)
				if !mok {
					return nil, nil, false, false, false
				}
				if mEsc {
					return nil, nil, false, false, true
				}
				methodRaw = data[ms:me]
				hasMethod = true
				i = nextVal
			} else {
				_, _, nextVal, vok := skipJSONValue(data, i)
				if !vok {
					return nil, nil, false, false, false
				}
				// Last-key-wins semantics (RFC 8259 / encoding/json): a subsequent
				// non-string "method" (e.g. null) clears any earlier string "method".
				methodRaw = nil
				hasMethod = false
				i = nextVal
			}
		} else if len(key) == 2 && string(key) == "id" {
			vs, ve, nextVal, vok := skipJSONValue(data, i)
			if !vok {
				return nil, nil, false, false, false
			}
			idRaw = data[vs:ve]
			i = nextVal
		} else {
			_, _, nextVal, vok := skipJSONValue(data, i)
			if !vok {
				return nil, nil, false, false, false
			}
			i = nextVal
		}
		i = skipJSONWS(data, i)
		if i >= n {
			return nil, nil, false, false, false
		}
		if data[i] == ',' {
			i++
			continue
		}
		if data[i] == '}' {
			i = skipJSONWS(data, i+1)
			return idRaw, methodRaw, hasMethod, i == n, false
		}
		return nil, nil, false, false, false
	}
}

// AppendStdoutValidated validates line as a strict RFC 8259 JSON object via
// stdlib json.Valid (0-alloc), extracts id/method in a single pass, and stores
// it in the tiered buffer. Returns (frame, false) if line is not valid JSON.
func (b *tieredBuffer) AppendStdoutValidated(line []byte) (BufferedFrame, bool) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' || !json.Valid(trimmed) {
		return BufferedFrame{}, false
	}
	idRaw, methodRaw, hasMethod, valid, fallback := scanJSONRPCHeaderFast(trimmed)
	if fallback || !valid {
		var hdr jsonRPCHeader
		if err := json.Unmarshal(trimmed, &hdr); err != nil {
			return BufferedFrame{}, false
		}
		idRaw = hdr.ID
		methodRaw = []byte(strings.TrimSpace(hdr.Method))
		hasMethod = len(methodRaw) > 0
	}
	return b.appendClassified(trimmed, idRaw, methodRaw, hasMethod), true
}

// AppendStdout classifies and stores a single JSON-RPC stdout line from a child CLI.
func (b *tieredBuffer) AppendStdout(line []byte) BufferedFrame {
	trimmed := bytes.TrimSpace(line)
	idRaw, methodRaw, hasMethod, valid, fallback := scanJSONRPCHeaderFast(trimmed)
	if fallback || !valid {
		var hdr jsonRPCHeader
		_ = json.Unmarshal(trimmed, &hdr)
		idRaw = hdr.ID
		methodRaw = []byte(strings.TrimSpace(hdr.Method))
		hasMethod = len(methodRaw) > 0
	}
	return b.appendClassified(trimmed, idRaw, methodRaw, hasMethod)
}

func (b *tieredBuffer) appendClassified(trimmed, idRaw, methodRaw []byte, hasMethod bool) BufferedFrame {
	lineCopy := make(json.RawMessage, len(trimmed))
	copy(lineCopy, trimmed)

	trimmedMethod := bytes.TrimSpace(methodRaw)
	hasID := hasNonNullID(idRaw)
	nonEmptyMethod := hasMethod && len(trimmedMethod) > 0

	isResponse := hasID && !nonEmptyMethod
	isTurnLifecycle := !hasID && nonEmptyMethod && isTurnLifecycleMethodBytes(trimmedMethod)
	isServerReq := hasID && nonEmptyMethod
	isCritical := isResponse || isTurnLifecycle

	var method string
	var paramsCopy json.RawMessage
	if isServerReq {
		method = string(trimmedMethod)
		var p jsonRPCParamsPeek
		if err := json.Unmarshal(lineCopy, &p); err == nil && len(p.Params) > 0 {
			paramsCopy = cloneRaw(p.Params)
		}
	}

	b.mu.Lock()
	defer b.mu.Unlock()

	b.nextSeq++
	seq := b.nextSeq
	frame := BufferedFrame{
		Seq:      seq,
		Line:     lineCopy,
		Critical: isCritical,
	}

	inRing := false
	if len(lineCopy) <= b.maxSingleRingBytes {
		b.ring.push(frame, b.ringMaxFrames)
		inRing = true
	}

	inCritical := false
	if isCritical && len(lineCopy) <= b.criticalMaxBytes {
		b.critical.push(frame, b.criticalMaxFrames)
		b.criticalSeqs[seq] = struct{}{}
		inCritical = true
		for b.critical.len() > 0 && (b.critical.len() > b.criticalMaxFrames || b.critical.bytes > b.criticalMaxBytes) {
			evicted := b.critical.popFront()
			delete(b.criticalSeqs, evicted.Seq)
			if !b.hasSeqInRingLocked(evicted.Seq) {
				b.droppedFrames++
			}
		}
		b.criticalBytes = b.critical.bytes
	}

	inPending := false
	if isServerReq {
		key := canonicalJSONID(idRaw)
		entryBytes := len(lineCopy) + len(paramsCopy)
		if key != "" && entryBytes <= b.pendingMaxBytes {
			inPending = true
			if existing, exists := b.pendingByKey[key]; exists {
				delete(b.pendingSeqs, existing.seq)
				b.pendingBytes -= existing.bytes
				existing.seq = seq
				existing.bytes = entryBytes
				existing.req = PendingServerRequest{
					RawID:      cloneRaw(bytes.TrimSpace(idRaw)),
					Method:     method,
					Params:     paramsCopy,
					RawLine:    cloneRaw(lineCopy),
					ReceivedAt: time.Now().Unix(),
				}
				b.pendingBytes += entryBytes
				b.pendingSeqs[seq] = struct{}{}
			} else {
				entry := &pendingReqEntry{
					key:   key,
					seq:   seq,
					bytes: entryBytes,
					req: PendingServerRequest{
						RawID:      cloneRaw(bytes.TrimSpace(idRaw)),
						Method:     method,
						Params:     paramsCopy,
						RawLine:    cloneRaw(lineCopy),
						ReceivedAt: time.Now().Unix(),
					},
				}
				b.pendingOrder = append(b.pendingOrder, key)
				b.pendingByKey[key] = entry
				b.pendingBytes += entryBytes
				b.pendingSeqs[seq] = struct{}{}
			}
			for len(b.pendingOrder) > 0 && (len(b.pendingOrder) > b.pendingMaxReqs || b.pendingBytes > b.pendingMaxBytes) {
				oldKey := b.pendingOrder[0]
				b.pendingOrder[0] = ""
				b.pendingOrder = b.pendingOrder[1:]
				if old, ok := b.pendingByKey[oldKey]; ok {
					delete(b.pendingByKey, oldKey)
					delete(b.pendingSeqs, old.seq)
					b.pendingBytes -= old.bytes
					if b.pendingBytes < 0 {
						b.pendingBytes = 0
					}
					if !b.hasSeqInRingLocked(old.seq) {
						b.droppedFrames++
					}
				}
			}
		}
	}

	if !inRing && !inCritical && !inPending {
		b.droppedFrames++
	}

	// Enforce ring caps after critical/pending registration so preserved frames
	// evicted from the streaming ring are not miscounted as dropped.
	b.evictRingLocked()

	// frame.Line is immutable once stored in the ring; returning it directly avoids
	// an unnecessary full-line heap copy on every stdout event.
	return frame
}

func (b *tieredBuffer) hasSeqInRingLocked(seq uint64) bool {
	n := b.ring.len()
	if n == 0 || seq < b.ring.at(0).Seq || seq > b.ring.at(n-1).Seq {
		return false
	}
	idx := sort.Search(n, func(i int) bool {
		return b.ring.at(i).Seq >= seq
	})
	return idx < n && b.ring.at(idx).Seq == seq
}

func (b *tieredBuffer) evictRingLocked() {
	for b.ring.len() > 0 && (b.ring.bytes > b.ringMaxBytes || b.ring.len() > b.ringMaxFrames) {
		evicted := b.ring.popFront()
		_, inCritical := b.criticalSeqs[evicted.Seq]
		_, inPending := b.pendingSeqs[evicted.Seq]
		if !inCritical && !inPending {
			b.droppedFrames++
		}
	}
}

// NoteClientStdin inspects a client-written JSON-RPC line to track the monotonic
// numeric RPC ID floor and clear answered server-initiated requests.
func (b *tieredBuffer) NoteClientStdin(line []byte) {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return
	}
	var hdr jsonRPCHeader
	if err := json.Unmarshal(trimmed, &hdr); err != nil {
		return
	}
	if !hasNonNullID(hdr.ID) {
		return
	}
	method := strings.TrimSpace(hdr.Method)

	b.mu.Lock()
	defer b.mu.Unlock()

	if method != "" {
		// Client-initiated request: bump nextRPCIDFloor above any numeric ID.
		if n, ok := parseInt64JSON(hdr.ID); ok && n >= 0 {
			nextFloor := int64(math.MaxInt64)
			if n < math.MaxInt64 {
				nextFloor = n + 1
			}
			if nextFloor > b.nextRPCIDFloor {
				b.nextRPCIDFloor = nextFloor
			}
		}
		return
	}

	// Client response to a server-initiated request: remove matching pending entry.
	key := canonicalJSONID(hdr.ID)
	if key == "" {
		return
	}
	entry, ok := b.pendingByKey[key]
	if !ok {
		return
	}
	delete(b.pendingByKey, key)
	delete(b.pendingSeqs, entry.seq)
	b.pendingBytes -= entry.bytes
	if b.pendingBytes < 0 {
		b.pendingBytes = 0
	}
	for i, k := range b.pendingOrder {
		if k == key {
			copy(b.pendingOrder[i:], b.pendingOrder[i+1:])
			b.pendingOrder[len(b.pendingOrder)-1] = ""
			b.pendingOrder = b.pendingOrder[:len(b.pendingOrder)-1]
			break
		}
	}
}

// Ack evicts acknowledged frames (Seq <= seq) from both the streaming ring
// and the critical queue without removing unanswered server requests.
func (b *tieredBuffer) Ack(seq uint64) {
	if seq == 0 {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()

	for b.ring.len() > 0 && b.ring.at(0).Seq <= seq {
		b.ring.popFront()
	}

	for b.critical.len() > 0 && b.critical.at(0).Seq <= seq {
		evicted := b.critical.popFront()
		delete(b.criticalSeqs, evicted.Seq)
	}
	b.criticalBytes = b.critical.bytes
}

// ReplaySince returns the merge-deduplicated sequence of buffered ring and critical
// frames with Seq > afterSeq sorted ascending, along with all unanswered server
// requests and the cumulative dropped-frame counter.
func (b *tieredBuffer) ReplaySince(afterSeq uint64) ReplayResult {
	b.mu.Lock()
	defer b.mu.Unlock()

	ringLen := b.ring.len()
	critLen := b.critical.len()
	bySeq := make(map[uint64]BufferedFrame, ringLen+critLen)
	for i := 0; i < ringLen; i++ {
		f := b.ring.at(i)
		if f.Seq > afterSeq {
			bySeq[f.Seq] = BufferedFrame{
				Seq:      f.Seq,
				Line:     cloneRaw(f.Line),
				Critical: f.Critical,
			}
		}
	}
	for i := 0; i < critLen; i++ {
		f := b.critical.at(i)
		if f.Seq > afterSeq {
			bySeq[f.Seq] = BufferedFrame{
				Seq:      f.Seq,
				Line:     cloneRaw(f.Line),
				Critical: true,
			}
		}
	}

	frames := make([]BufferedFrame, 0, len(bySeq))
	for _, f := range bySeq {
		frames = append(frames, f)
	}
	sort.Slice(frames, func(i, j int) bool {
		return frames[i].Seq < frames[j].Seq
	})

	var startSeq uint64
	if ringLen > 0 {
		startSeq = b.ring.at(0).Seq
	}
	if critLen > 0 && (startSeq == 0 || b.critical.at(0).Seq < startSeq) {
		startSeq = b.critical.at(0).Seq
	}

	return ReplayResult{
		Frames:                frames,
		PendingServerRequests: b.copyPendingLocked(),
		DroppedFrames:         b.droppedFrames,
		BufferStartSeq:        startSeq,
		BufferEndSeq:          b.nextSeq,
	}
}

type bufferStats struct {
	startSeq       uint64
	endSeq         uint64
	droppedFrames  uint64
	bufferedBytes  int
	bufferedFrames int
	nextRPCIDFloor int64
	pending        []PendingServerRequest
}

func (b *tieredBuffer) stats() bufferStats {
	b.mu.Lock()
	defer b.mu.Unlock()

	ringLen := b.ring.len()
	critLen := b.critical.len()
	var startSeq uint64
	if ringLen > 0 {
		startSeq = b.ring.at(0).Seq
	}
	if critLen > 0 && (startSeq == 0 || b.critical.at(0).Seq < startSeq) {
		startSeq = b.critical.at(0).Seq
	}

	bufferedFrames := critLen
	for i := 0; i < ringLen; i++ {
		if _, dup := b.criticalSeqs[b.ring.at(i).Seq]; !dup {
			bufferedFrames++
		}
	}

	return bufferStats{
		startSeq:       startSeq,
		endSeq:         b.nextSeq,
		droppedFrames:  b.droppedFrames,
		bufferedBytes:  b.ring.bytes,
		bufferedFrames: bufferedFrames,
		nextRPCIDFloor: b.nextRPCIDFloor,
		pending:        b.copyPendingLocked(),
	}
}

func (b *tieredBuffer) copyPendingLocked() []PendingServerRequest {
	if len(b.pendingOrder) == 0 {
		return nil
	}
	out := make([]PendingServerRequest, 0, len(b.pendingOrder))
	for _, k := range b.pendingOrder {
		entry, ok := b.pendingByKey[k]
		if !ok {
			continue
		}
		out = append(out, PendingServerRequest{
			RawID:      cloneRaw(entry.req.RawID),
			Method:     entry.req.Method,
			Params:     cloneRaw(entry.req.Params),
			RawLine:    cloneRaw(entry.req.RawLine),
			ReceivedAt: entry.req.ReceivedAt,
		})
	}
	return out
}
