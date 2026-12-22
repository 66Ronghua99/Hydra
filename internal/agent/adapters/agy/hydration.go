package agy

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

type fullHydrationTarget struct {
	entryIdx            int
	lineNum             int
	hasStepIndex        bool
	stepIndex           int
	rowType             string
	compactContent      string
	needsFullText       bool
	needsFullAskArgs    bool
	compactAskQuestions []agyAskQuestion
}

type hydratedFullRow struct {
	hasContent      bool
	content         string
	hasAskQuestions bool
	askQuestions    []agyAskQuestion
}

func needsContentHydration(truncatedFields []string, content string) bool {
	if slices.Contains(truncatedFields, "content") {
		return true
	}
	return hasAgyTruncationMarker(content)
}

func findAgyTruncationMarker(s string) (start, end int, ok bool) {
	const prefix = "<truncated "
	const suffix = " bytes>"
	offset := 0
	for {
		idx := strings.Index(s[offset:], prefix)
		if idx < 0 {
			return 0, 0, false
		}
		mStart := offset + idx
		afterIdx := mStart + len(prefix)
		digits := 0
		for afterIdx+digits < len(s) && s[afterIdx+digits] >= '0' && s[afterIdx+digits] <= '9' {
			digits++
		}
		if digits > 0 && strings.HasPrefix(s[afterIdx+digits:], suffix) {
			return mStart, afterIdx + digits + len(suffix), true
		}
		offset = afterIdx
	}
}

func hasAgyTruncationMarker(s string) bool {
	_, _, ok := findAgyTruncationMarker(s)
	return ok
}

// fullContentMatchesCompact verifies that a candidate full transcript content
// aligns with the compact truncated preview, preventing cross-wiring unrelated
// turns if step indices were reset or lines drifted.
func fullContentMatchesCompact(compact, full string) bool {
	if strings.TrimSpace(full) == "" {
		return false
	}
	foundMarker := false
	offset := 0
	for offset < len(compact) {
		relStart, relEnd, ok := findAgyTruncationMarker(compact[offset:])
		if !ok {
			break
		}
		foundMarker = true
		mStart := offset + relStart
		mEnd := offset + relEnd
		prefix := strings.TrimSuffix(compact[:mStart], "\n")
		suffix := strings.TrimPrefix(compact[mEnd:], "\n")
		prefixOK := prefix == "" || strings.HasPrefix(full, prefix)
		suffixOK := prefix != "" || suffix == "" || strings.HasSuffix(full, suffix)
		if prefixOK && suffixOK {
			return true
		}
		offset = mEnd
	}
	// If compact had truncated_fields=["content"] without the literal marker,
	// accept non-empty full content matched by line/step_index + type.
	return !foundMarker
}

func matchFullHydrationRow(tgt fullHydrationTarget, rowType, fullContent string, toolCalls []agyToolCall) (hydratedFullRow, bool) {
	if rowType != tgt.rowType {
		return hydratedFullRow{}, false
	}
	var out hydratedFullRow
	if tgt.needsFullText {
		if !fullContentMatchesCompact(tgt.compactContent, fullContent) {
			return hydratedFullRow{}, false
		}
		out.hasContent = true
		out.content = fullContent
	}
	if tgt.needsFullAskArgs {
		if !tgt.needsFullText && strings.TrimSpace(tgt.compactContent) != strings.TrimSpace(fullContent) {
			return hydratedFullRow{}, false
		}
		if !hasAskQuestionToolCall(toolCalls) {
			return hydratedFullRow{}, false
		}
		qs, _ := extractAskQuestions(toolCalls)
		if len(qs) > 0 {
			if !fullAskQuestionsMatchCompact(tgt.compactAskQuestions, qs) {
				return hydratedFullRow{}, false
			}
			out.hasAskQuestions = true
			out.askQuestions = qs
		} else if !tgt.needsFullText {
			return hydratedFullRow{}, false
		}
	}
	if !out.hasContent && !out.hasAskQuestions {
		return hydratedFullRow{}, false
	}
	return out, true
}

func (a *Adapter) hydrateFullContents(compactPath string, targets []fullHydrationTarget) (map[int]hydratedFullRow, adapters.FileStatSnapshot, bool) {
	hydrated, fullStat, stable, _, _, _ := a.hydrateFullContentsFrom(compactPath, targets, nil, "", 0, 0, true)
	return hydrated, fullStat, stable
}

func (a *Adapter) hydrateFullContentsFrom(
	compactPath string,
	targets []fullHydrationTarget,
	root *os.Root,
	relFull string,
	startOffset int64,
	startLineNum int,
	startAligned bool,
) (map[int]hydratedFullRow, adapters.FileStatSnapshot, bool, int64, int, bool) {
	if len(targets) == 0 {
		return nil, adapters.FileStatSnapshot{}, true, startOffset, startLineNum, startAligned
	}
	var (
		f   *os.File
		fi  os.FileInfo
		err error
	)
	if root != nil && relFull != "" {
		f, err = root.OpenFile(relFull, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
		if err == nil {
			fi, err = f.Stat()
			if err != nil || !fi.Mode().IsRegular() {
				_ = f.Close()
				f = nil
				err = errors.New("full transcript is not a regular file")
			}
		}
	} else {
		fullPath := filepath.Join(filepath.Dir(compactPath), "transcript_full.jsonl")
		f, fi, _, err = a.openRegularUnderBrain(fullPath)
	}
	if err != nil {
		return nil, adapters.FileStatSnapshot{}, true, 0, 0, false
	}
	defer f.Close()
	a.fullHydrateScans.Add(1)
	fullStat := adapters.SnapshotFileStat(fi)

	byLine := make(map[int]fullHydrationTarget, len(targets))
	byStep := make(map[int][]fullHydrationTarget, len(targets))
	minNeededLine := 0
	maxNeededLine := 0
	remainingGenericSteps := 0
	for _, tgt := range targets {
		byLine[tgt.lineNum] = tgt
		if minNeededLine == 0 || tgt.lineNum < minNeededLine {
			minNeededLine = tgt.lineNum
		}
		if tgt.lineNum > maxNeededLine {
			maxNeededLine = tgt.lineNum
		}
		if tgt.hasStepIndex {
			byStep[tgt.stepIndex] = append(byStep[tgt.stepIndex], tgt)
			if tgt.rowType == "GENERIC" {
				remainingGenericSteps++
			}
		}
	}

	lineNum := 0
	curOffset := int64(0)
	lineAligned := true
	rewound := false
	// Resume from the previously hydrated byte offset when all new targets lie after startLineNum.
	if startAligned && startOffset > 0 && startLineNum > 0 && minNeededLine > startLineNum && fi.Size() >= startOffset {
		if _, serr := f.Seek(startOffset, io.SeekStart); serr == nil {
			lineNum = startLineNum
			curOffset = startOffset
		}
	}

	hydrated := make(map[int]hydratedFullRow, len(targets))
	reader := bufio.NewReaderSize(f, readBufSize)

	removeStepTarget := func(stepIdx, entryIdx int) {
		cands := byStep[stepIdx]
		if len(cands) == 0 {
			return
		}
		var rest []fullHydrationTarget
		for _, tgt := range cands {
			if tgt.entryIdx != entryIdx {
				rest = append(rest, tgt)
			} else if tgt.rowType == "GENERIC" {
				remainingGenericSteps--
			}
		}
		if len(rest) == 0 {
			delete(byStep, stepIdx)
		} else {
			byStep[stepIdx] = rest
		}
	}

	resolveOneByStep := func(stepIdx int, rowType, content string, toolCalls []agyToolCall) {
		cands := byStep[stepIdx]
		if len(cands) == 0 {
			return
		}
		matched := false
		var rest []fullHydrationTarget
		for _, tgt := range cands {
			if _, already := hydrated[tgt.entryIdx]; already {
				if tgt.rowType == "GENERIC" {
					remainingGenericSteps--
				}
				continue
			}
			if !matched {
				if h, ok := matchFullHydrationRow(tgt, rowType, content, toolCalls); ok {
					hydrated[tgt.entryIdx] = h
					delete(byLine, tgt.lineNum)
					if tgt.rowType == "GENERIC" {
						remainingGenericSteps--
					}
					matched = true
					continue
				}
			}
			rest = append(rest, tgt)
		}
		if len(rest) == 0 {
			delete(byStep, stepIdx)
		} else {
			byStep[stepIdx] = rest
		}
	}

	for len(hydrated) < len(targets) {
		if lineAligned {
			lineNum++
			if lineNum > maxNeededLine {
				break
			}
			tgt, wanted := byLine[lineNum]
			if !wanted {
				skipped, endedNL, derr := discardLineCount(reader)
				if !endedNL || derr != nil {
					curOffset = 0
					lineAligned = false
					if startOffset > 0 && !rewound && len(byStep) > 0 {
						rewound = true
						if _, serr := f.Seek(0, io.SeekStart); serr == nil {
							reader.Reset(f)
							continue
						}
					}
					break
				}
				curOffset += skipped
				continue
			}
			rawLine, consumed, endedNL, oversized, readErr := adapters.ReadLineCappedCount(reader, adapters.MaxJSONLLineBytes)
			if endedNL {
				curOffset += consumed
			} else {
				curOffset = 0
				lineAligned = false
			}
			if !oversized && len(rawLine) > 0 {
				line := bytes.TrimSpace(rawLine)
				if len(line) > 0 {
					var row struct {
						StepIndex *int          `json:"step_index"`
						Type      string        `json:"type"`
						Content   string        `json:"content"`
						ToolCalls []agyToolCall `json:"tool_calls"`
					}
					if json.Unmarshal(line, &row) == nil {
						stepMatches := (!tgt.hasStepIndex && row.StepIndex == nil) ||
							(tgt.hasStepIndex && row.StepIndex != nil && *row.StepIndex == tgt.stepIndex)
						if stepMatches {
							if h, ok := matchFullHydrationRow(tgt, row.Type, row.Content, row.ToolCalls); ok {
								hydrated[tgt.entryIdx] = h
								delete(byLine, lineNum)
								if tgt.hasStepIndex {
									removeStepTarget(tgt.stepIndex, tgt.entryIdx)
								}
							} else {
								lineAligned = false
							}
						} else {
							lineAligned = false
						}
					} else {
						lineAligned = false
					}
				} else {
					lineAligned = false
				}
			}
			if !lineAligned {
				if len(byStep) == 0 {
					break
				}
				if !rewound {
					rewound = true
					curOffset = 0
					if _, serr := f.Seek(0, io.SeekStart); serr != nil {
						break
					}
					reader.Reset(f)
					continue
				}
			}
			if readErr != nil {
				break
			}
			continue
		}

		// Fallback when compact and full line numbers drifted: match remaining targets by step_index + type.
		if len(byStep) == 0 {
			break
		}
		rawLine, oversized, readErr := adapters.ReadLineCapped(reader, adapters.MaxJSONLLineBytes)
		if !oversized && len(rawLine) > 0 {
			if bytes.Contains(rawLine, []byte(`"USER_INPUT"`)) ||
				bytes.Contains(rawLine, []byte(`"PLANNER_RESPONSE"`)) ||
				(remainingGenericSteps > 0 && bytes.Contains(rawLine, []byte(`"GENERIC"`))) {
				line := bytes.TrimSpace(rawLine)
				if len(line) > 0 {
					var row struct {
						StepIndex *int          `json:"step_index"`
						Type      string        `json:"type"`
						Content   string        `json:"content"`
						ToolCalls []agyToolCall `json:"tool_calls"`
					}
					if json.Unmarshal(line, &row) == nil && row.StepIndex != nil {
						resolveOneByStep(*row.StepIndex, row.Type, row.Content, row.ToolCalls)
					}
				}
			}
		}
		if readErr != nil {
			break
		}
	}
	postFI, postErr := f.Stat()
	stable := postErr == nil && fi != nil &&
		postFI.Size() == fi.Size() &&
		postFI.ModTime().UnixNano() == fi.ModTime().UnixNano()
	if !lineAligned {
		curOffset = 0
		lineNum = 0
	}
	return hydrated, fullStat, stable, curOffset, lineNum, lineAligned
}

func discardLineCount(r *bufio.Reader) (int64, bool, error) {
	var total int64
	for {
		chunk, err := r.ReadSlice('\n')
		total += int64(len(chunk))
		if err == nil {
			return total, true, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		return total, false, err
	}
}
