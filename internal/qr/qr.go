package qr

import (
	"fmt"
	"net/url"
	"strings"
)

// Matrix represents an ISO/IEC 18004 QR Code boolean grid (true = dark module).
type Matrix struct {
	Version int
	Size    int
	Modules [][]bool
}

type versionSpecM struct {
	version             int
	totalCodewords      int
	ecPerBlock          int
	group1Blocks        int
	group1DataCodewords int
	group2Blocks        int
	group2DataCodewords int
	alignmentCenters    []int
}

var versionSpecsM = []versionSpecM{
	{1, 26, 10, 1, 16, 0, 0, nil},
	{2, 44, 16, 1, 28, 0, 0, []int{6, 18}},
	{3, 70, 26, 1, 44, 0, 0, []int{6, 22}},
	{4, 100, 18, 2, 32, 0, 0, []int{6, 26}},
	{5, 134, 24, 2, 43, 0, 0, []int{6, 30}},
	{6, 172, 16, 4, 27, 0, 0, []int{6, 34}},
	{7, 196, 18, 4, 31, 0, 0, []int{6, 22, 38}},
	{8, 242, 22, 2, 38, 2, 39, []int{6, 24, 42}},
	{9, 292, 22, 3, 36, 2, 37, []int{6, 26, 46}},
	{10, 346, 26, 4, 43, 1, 44, []int{6, 28, 50}},
	{11, 404, 30, 1, 50, 4, 51, []int{6, 30, 54}},
	{12, 466, 22, 6, 36, 2, 37, []int{6, 32, 58}},
	{13, 532, 22, 8, 37, 1, 38, []int{6, 34, 62}},
	{14, 581, 24, 4, 40, 5, 41, []int{6, 26, 46, 66}},
	{15, 655, 24, 5, 41, 5, 42, []int{6, 26, 48, 70}},
}

var (
	gfExp [512]byte
	gfLog [256]byte
)

func init() {
	x := 1
	for i := 0; i < 255; i++ {
		gfExp[i] = byte(x)
		gfLog[x] = byte(i)
		x <<= 1
		if x&0x100 != 0 {
			x ^= 0x11d
		}
	}
	for i := 255; i < 512; i++ {
		gfExp[i] = gfExp[i-255]
	}
}

func gfMul(a, b byte) byte {
	if a == 0 || b == 0 {
		return 0
	}
	return gfExp[int(gfLog[a])+int(gfLog[b])]
}

func rsGeneratorPoly(degree int) []byte {
	poly := []byte{1}
	for i := 0; i < degree; i++ {
		next := make([]byte, len(poly)+1)
		factor := gfExp[i]
		for j := 0; j < len(poly); j++ {
			next[j] ^= poly[j]
			next[j+1] ^= gfMul(poly[j], factor)
		}
		poly = next
	}
	return poly
}

func rsComputeECC(data []byte, ecCount int) []byte {
	gen := rsGeneratorPoly(ecCount)
	rem := make([]byte, ecCount)
	for _, b := range data {
		factor := b ^ rem[0]
		copy(rem, rem[1:])
		rem[ecCount-1] = 0
		if factor != 0 {
			for j := 0; j < ecCount; j++ {
				rem[j] ^= gfMul(gen[j+1], factor)
			}
		}
	}
	return rem
}

// NormalizeHubOrigin strips userinfo, path, query, and fragment so a Hub QR code
// strictly encodes the scheme + host[:port] origin and can never leak secrets.
func NormalizeHubOrigin(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("hub URL must not be empty")
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < 0x20 || trimmed[i] == 0x7f {
			return "", fmt.Errorf("hub URL must not contain control characters")
		}
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("parse hub URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("hub URL scheme %q must be https or http", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return "", fmt.Errorf("hub URL must include a host")
	}
	if strings.HasPrefix(host, "-") {
		return "", fmt.Errorf("hub URL host %q must not start with '-'", host)
	}
	port := u.Port()
	if (scheme == "https" && port == "443") || (scheme == "http" && port == "80") {
		port = ""
	}
	cleanHost := strings.ToLower(strings.TrimSuffix(host, "."))
	if strings.Contains(cleanHost, ":") {
		cleanHost = "[" + cleanHost + "]"
	}
	if port != "" {
		return fmt.Sprintf("%s://%s:%s", scheme, cleanHost, port), nil
	}
	return fmt.Sprintf("%s://%s", scheme, cleanHost), nil
}

// Encode encodes text in ISO/IEC 18004 Byte mode at ECC Level M (Versions 1..15).
func Encode(text string) (*Matrix, error) {
	if text == "" {
		return nil, fmt.Errorf("QR payload must not be empty")
	}
	raw := []byte(text)
	spec, err := selectVersionM(len(raw))
	if err != nil {
		return nil, err
	}
	dataCW := encodeDataCodewords(raw, spec)
	codewords := interleaveBlocks(dataCW, spec)

	base, isFunc := placeFunctionPatterns(spec)
	size := len(base)

	bitIndex := 0
	totalBits := len(codewords) * 8
	upward := true
	for right := size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5
		}
		for step := 0; step < size; step++ {
			r := step
			if upward {
				r = size - 1 - step
			}
			for dx := 0; dx < 2; dx++ {
				c := right - dx
				if isFunc[r][c] {
					continue
				}
				dark := false
				if bitIndex < totalBits {
					byteVal := codewords[bitIndex>>3]
					dark = ((byteVal >> (7 - (bitIndex & 7))) & 1) == 1
					bitIndex++
				}
				base[r][c] = dark
			}
		}
		upward = !upward
	}

	bestScore := int(^uint(0) >> 1)
	var bestModules [][]bool
	for mask := 0; mask < 8; mask++ {
		cand := cloneMatrix(base)
		for r := 0; r < size; r++ {
			for c := 0; c < size; c++ {
				if !isFunc[r][c] && applyMaskPredicate(mask, r, c) {
					cand[r][c] = !cand[r][c]
				}
			}
		}
		drawFormatInfo(cand, mask)
		s := penaltyScore(cand)
		if s < bestScore {
			bestScore = s
			bestModules = cand
		}
	}

	return &Matrix{
		Version: spec.version,
		Size:    size,
		Modules: bestModules,
	}, nil
}

// RenderTerminal renders a QR matrix using compact Unicode half-blocks (2 rows per line)
// with a light quiet zone (light = '█', dark = ' ') so mobile cameras scan reliably on
// standard dark and light terminals without requiring ANSI color escape codes.
func RenderTerminal(m *Matrix, quietZone int) string {
	if m == nil || m.Size == 0 {
		return ""
	}
	if quietZone < 1 {
		quietZone = 2
	}
	total := m.Size + quietZone*2
	isLight := func(r, c int) bool {
		mr := r - quietZone
		mc := c - quietZone
		if mr < 0 || mr >= m.Size || mc < 0 || mc >= m.Size {
			return true
		}
		return !m.Modules[mr][mc]
	}

	var sb strings.Builder
	for r := 0; r < total; r += 2 {
		for c := 0; c < total; c++ {
			topLight := isLight(r, c)
			botLight := true
			if r+1 < total {
				botLight = isLight(r+1, c)
			}
			switch {
			case topLight && botLight:
				sb.WriteRune('█')
			case topLight && !botLight:
				sb.WriteRune('▀')
			case !topLight && botLight:
				sb.WriteRune('▄')
			default:
				sb.WriteRune(' ')
			}
		}
		sb.WriteByte('\n')
	}
	return sb.String()
}

func selectVersionM(byteLen int) (versionSpecM, error) {
	for _, spec := range versionSpecsM {
		totalDataCW := spec.group1Blocks*spec.group1DataCodewords + spec.group2Blocks*spec.group2DataCodewords
		countBits := 8
		if spec.version >= 10 {
			countBits = 16
		}
		if 4+countBits+byteLen*8 <= totalDataCW*8 {
			return spec, nil
		}
	}
	return versionSpecM{}, fmt.Errorf("input (%d bytes) exceeds QR Version 15-M capacity", byteLen)
}

func encodeDataCodewords(raw []byte, spec versionSpecM) []byte {
	totalDataCW := spec.group1Blocks*spec.group1DataCodewords + spec.group2Blocks*spec.group2DataCodewords
	totalDataBits := totalDataCW * 8
	bits := make([]byte, 0, totalDataBits)
	pushBits := func(val, length int) {
		for i := length - 1; i >= 0; i-- {
			bits = append(bits, byte((val>>i)&1))
		}
	}

	// Byte mode indicator (0100)
	pushBits(0b0100, 4)
	if spec.version <= 9 {
		pushBits(len(raw), 8)
	} else {
		pushBits(len(raw), 16)
	}
	for _, b := range raw {
		pushBits(int(b), 8)
	}
	term := totalDataBits - len(bits)
	if term > 4 {
		term = 4
	}
	pushBits(0, term)
	for len(bits)%8 != 0 {
		bits = append(bits, 0)
	}

	out := make([]byte, totalDataCW)
	byteIdx := 0
	for i := 0; i < len(bits); i += 8 {
		var b byte
		for k := 0; k < 8; k++ {
			b = (b << 1) | bits[i+k]
		}
		out[byteIdx] = b
		byteIdx++
	}
	padBytes := [2]byte{0xec, 0x11}
	for p := 0; byteIdx < totalDataCW; p++ {
		out[byteIdx] = padBytes[p%2]
		byteIdx++
	}
	return out
}

func interleaveBlocks(data []byte, spec versionSpecM) []byte {
	totalBlocks := spec.group1Blocks + spec.group2Blocks
	dataBlocks := make([][]byte, 0, totalBlocks)
	ecBlocks := make([][]byte, 0, totalBlocks)
	offset := 0

	for i := 0; i < spec.group1Blocks; i++ {
		blk := data[offset : offset+spec.group1DataCodewords]
		offset += spec.group1DataCodewords
		dataBlocks = append(dataBlocks, blk)
		ecBlocks = append(ecBlocks, rsComputeECC(blk, spec.ecPerBlock))
	}
	for i := 0; i < spec.group2Blocks; i++ {
		blk := data[offset : offset+spec.group2DataCodewords]
		offset += spec.group2DataCodewords
		dataBlocks = append(dataBlocks, blk)
		ecBlocks = append(ecBlocks, rsComputeECC(blk, spec.ecPerBlock))
	}

	out := make([]byte, spec.totalCodewords)
	pos := 0
	maxDataLen := spec.group1DataCodewords
	if spec.group2DataCodewords > maxDataLen {
		maxDataLen = spec.group2DataCodewords
	}
	for i := 0; i < maxDataLen; i++ {
		for _, blk := range dataBlocks {
			if i < len(blk) {
				out[pos] = blk[i]
				pos++
			}
		}
	}
	for i := 0; i < spec.ecPerBlock; i++ {
		for _, ec := range ecBlocks {
			out[pos] = ec[i]
			pos++
		}
	}
	return out
}

func formatBits(mask int) int {
	// ECC Level M = 00
	data := (0b00 << 3) | (mask & 0x7)
	rem := data << 10
	for i := 14; i >= 10; i-- {
		if (rem>>i)&1 != 0 {
			rem ^= 0x537 << (i - 10)
		}
	}
	return ((data << 10) | rem) ^ 0x5412
}

func versionBits(version int) int {
	rem := version << 12
	for i := 17; i >= 12; i-- {
		if (rem>>i)&1 != 0 {
			rem ^= 0x1f25 << (i - 12)
		}
	}
	return (version << 12) | rem
}

func applyMaskPredicate(mask, r, c int) bool {
	switch mask {
	case 0:
		return (r+c)%2 == 0
	case 1:
		return r%2 == 0
	case 2:
		return c%3 == 0
	case 3:
		return (r+c)%3 == 0
	case 4:
		return ((r/2)+(c/3))%2 == 0
	case 5:
		return ((r*c)%2)+((r*c)%3) == 0
	case 6:
		return (((r*c)%2)+((r*c)%3))%2 == 0
	case 7:
		return (((r+c)%2)+((r*c)%3))%2 == 0
	default:
		return false
	}
}

func placeFunctionPatterns(spec versionSpecM) ([][]bool, [][]bool) {
	size := spec.version*4 + 17
	modules := make([][]bool, size)
	isFunc := make([][]bool, size)
	for i := 0; i < size; i++ {
		modules[i] = make([]bool, size)
		isFunc[i] = make([]bool, size)
	}
	setFunc := func(r, c int, dark bool) {
		if r >= 0 && r < size && c >= 0 && c < size {
			modules[r][c] = dark
			isFunc[r][c] = true
		}
	}

	drawFinder := func(top, left int) {
		for dr := -1; dr <= 7; dr++ {
			for dc := -1; dc <= 7; dc++ {
				r := top + dr
				c := left + dc
				if r < 0 || r >= size || c < 0 || c >= size {
					continue
				}
				inOuter := dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
				dark := inOuter && (dr == 0 || dr == 6 || dc == 0 || dc == 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4))
				setFunc(r, c, dark)
			}
		}
	}
	drawFinder(0, 0)
	drawFinder(0, size-7)
	drawFinder(size-7, 0)

	for i := 8; i < size-8; i++ {
		setFunc(6, i, i%2 == 0)
		setFunc(i, 6, i%2 == 0)
	}

	centers := spec.alignmentCenters
	for i := 0; i < len(centers); i++ {
		for j := 0; j < len(centers); j++ {
			if (i == 0 && j == 0) || (i == 0 && j == len(centers)-1) || (i == len(centers)-1 && j == 0) {
				continue
			}
			cr, cc := centers[i], centers[j]
			for dr := -2; dr <= 2; dr++ {
				for dc := -2; dc <= 2; dc++ {
					adr, adc := dr, dc
					if adr < 0 {
						adr = -adr
					}
					if adc < 0 {
						adc = -adc
					}
					dist := adr
					if adc > dist {
						dist = adc
					}
					setFunc(cr+dr, cc+dc, dist != 1)
				}
			}
		}
	}

	for i := 0; i <= 8; i++ {
		if i != 6 {
			setFunc(8, i, false)
			setFunc(i, 8, false)
		}
	}
	for i := size - 8; i < size; i++ {
		setFunc(8, i, false)
		setFunc(i, 8, false)
	}
	setFunc(size-8, 8, true)

	if spec.version >= 7 {
		vBits := versionBits(spec.version)
		for i := 0; i < 18; i++ {
			bit := ((vBits >> i) & 1) == 1
			a := i / 3
			b := size - 11 + (i % 3)
			setFunc(a, b, bit)
			setFunc(b, a, bit)
		}
	}
	return modules, isFunc
}

func drawFormatInfo(modules [][]bool, mask int) {
	size := len(modules)
	bits := formatBits(mask)
	bitAt := func(i int) bool { return ((bits >> i) & 1) == 1 }

	for i := 0; i <= 5; i++ {
		modules[8][i] = bitAt(14 - i)
	}
	modules[8][7] = bitAt(8)
	modules[8][8] = bitAt(7)
	modules[7][8] = bitAt(6)
	for i := 0; i <= 5; i++ {
		modules[5-i][8] = bitAt(5 - i)
	}
	for i := 0; i < 7; i++ {
		modules[size-1-i][8] = bitAt(14 - i)
	}
	for i := 0; i < 8; i++ {
		modules[8][size-8+i] = bitAt(7 - i)
	}
}

func penaltyScore(modules [][]bool) int {
	n := len(modules)
	score := 0

	for r := 0; r < n; r++ {
		runColor := modules[r][0]
		runLen := 1
		for c := 1; c < n; c++ {
			if modules[r][c] == runColor {
				runLen++
			} else {
				if runLen >= 5 {
					score += 3 + (runLen - 5)
				}
				runColor = modules[r][c]
				runLen = 1
			}
		}
		if runLen >= 5 {
			score += 3 + (runLen - 5)
		}
	}
	for c := 0; c < n; c++ {
		runColor := modules[0][c]
		runLen := 1
		for r := 1; r < n; r++ {
			if modules[r][c] == runColor {
				runLen++
			} else {
				if runLen >= 5 {
					score += 3 + (runLen - 5)
				}
				runColor = modules[r][c]
				runLen = 1
			}
		}
		if runLen >= 5 {
			score += 3 + (runLen - 5)
		}
	}

	for r := 0; r < n-1; r++ {
		for c := 0; c < n-1; c++ {
			color := modules[r][c]
			if color == modules[r][c+1] && color == modules[r+1][c] && color == modules[r+1][c+1] {
				score += 3
			}
		}
	}

	isPattern := func(arr []bool, i int) bool {
		return (arr[i] && !arr[i+1] && arr[i+2] && arr[i+3] && arr[i+4] && !arr[i+5] && arr[i+6] && !arr[i+7] && !arr[i+8] && !arr[i+9] && !arr[i+10]) ||
			(!arr[i] && !arr[i+1] && !arr[i+2] && !arr[i+3] && arr[i+4] && !arr[i+5] && arr[i+6] && arr[i+7] && arr[i+8] && !arr[i+9] && arr[i+10])
	}
	for r := 0; r < n; r++ {
		for c := 0; c <= n-11; c++ {
			if isPattern(modules[r], c) {
				score += 40
			}
		}
	}
	colBuf := make([]bool, n)
	for c := 0; c < n; c++ {
		for r := 0; r < n; r++ {
			colBuf[r] = modules[r][c]
		}
		for r := 0; r <= n-11; r++ {
			if isPattern(colBuf, r) {
				score += 40
			}
		}
	}

	dark := 0
	for r := 0; r < n; r++ {
		for c := 0; c < n; c++ {
			if modules[r][c] {
				dark++
			}
		}
	}
	pct := (dark * 100) / (n * n)
	diff := pct - 50
	if diff < 0 {
		diff = -diff
	}
	score += (diff / 5) * 10
	return score
}

func cloneMatrix(src [][]bool) [][]bool {
	out := make([][]bool, len(src))
	for i := range src {
		out[i] = make([]bool, len(src[i]))
		copy(out[i], src[i])
	}
	return out
}
