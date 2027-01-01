package coworker

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	coworkerSkillsDirName = "skills"
	skillMDFileName       = "SKILL.md"

	MaxCoworkerPrivateSkills    = 32
	MaxSkillMDBytes             = 256 * 1024
	MaxSkillDirFiles            = 64
	MaxSkillDirTotalBytes       = 2 * 1024 * 1024
	MaxSkillReadFileBytes       = 256 * 1024
	MaxInlinePrivateSkillsBytes = 4 * 1024
	MaxSkillDescriptionRunes    = 200
	maxSkillWalkDepth           = 16
)

var skillNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

// ValidateSkillName enforces ^[a-z0-9][a-z0-9._-]{0,63}$ and rejects traversal/separators.
func ValidateSkillName(name string) error {
	if !skillNamePattern.MatchString(name) || name == "." || name == ".." || strings.Contains(name, "..") {
		return fmt.Errorf("%w: invalid skill name %q (must match ^[a-z0-9][a-z0-9._-]{0,63}$ without '..')", ErrInvalidInput, name)
	}
	return nil
}

// ValidateSkillRelPath validates a relative file path inside a private skill directory
// and returns its canonical POSIX form (defaulting empty to "SKILL.md").
func ValidateSkillRelPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return skillMDFileName, nil
	}
	if strings.ContainsAny(trimmed, "\x00\r\n\\") {
		return "", fmt.Errorf("%w: invalid skill rel_path %q", ErrInvalidInput, raw)
	}
	if strings.HasPrefix(trimmed, "/") || filepath.IsAbs(trimmed) {
		return "", fmt.Errorf("%w: skill rel_path %q must be relative", ErrInvalidInput, raw)
	}
	parts := strings.Split(trimmed, "/")
	cleanParts := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: invalid path segment in skill rel_path %q", ErrInvalidInput, raw)
		}
		cleanParts = append(cleanParts, seg)
	}
	return path.Join(cleanParts...), nil
}

type skillHashEntry struct {
	relPath string
	data    []byte
}

// ComputeConfigHashWithSkills computes the canonical SHA-256 digest over coworker.yaml,
// SOUL.md, and all private skill files (sorted by POSIX relpath). When skillFiles is empty,
// the output is byte-for-byte identical to ComputeConfigHash(yamlBytes, soulBytes).
func ComputeConfigHashWithSkills(yamlBytes, soulBytes []byte, skillFiles []skillHashEntry) string {
	if len(skillFiles) == 0 {
		return ComputeConfigHash(yamlBytes, soulBytes)
	}
	sorted := make([]skillHashEntry, len(skillFiles))
	copy(sorted, skillFiles)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].relPath < sorted[j].relPath
	})

	h := sha256.New()
	_, _ = fmt.Fprintf(h, "coworker.yaml:%d\n", len(yamlBytes))
	_, _ = h.Write(yamlBytes)
	_, _ = fmt.Fprintf(h, "\nSOUL.md:%d\n", len(soulBytes))
	_, _ = h.Write(soulBytes)
	_, _ = fmt.Fprintf(h, "\nskills:%d\n", len(sorted))
	for _, f := range sorted {
		_, _ = fmt.Fprintf(h, "%s:%d\n", f.relPath, len(f.data))
		_, _ = h.Write(f.data)
		_, _ = h.Write([]byte("\n"))
	}
	return hex.EncodeToString(h.Sum(nil))
}

type skillFrontmatter struct {
	Name        string `yaml:"name"`
	Description string `yaml:"description"`
}

func parseSkillFrontmatter(dirName string, md []byte) (name, description string) {
	text := strings.ReplaceAll(string(md), "\r\n", "\n")
	body := text

	if strings.HasPrefix(text, "---\n") || text == "---" {
		rest := text[4:]
		if idx := strings.Index(rest, "\n---"); idx >= 0 {
			after := rest[idx+4:]
			if after == "" || strings.HasPrefix(after, "\n") {
				fmText := rest[:idx]
				var fm skillFrontmatter
				if err := yaml.Unmarshal([]byte(fmText), &fm); err == nil {
					name = strings.TrimSpace(fm.Name)
					description = strings.TrimSpace(fm.Description)
				}
				body = strings.TrimPrefix(after, "\n")
			}
		}
	}

	if name == "" {
		name = dirName
	}
	if description == "" {
		description = extractFirstParagraphLine(body)
	}
	description = truncateRunes(strings.Join(strings.Fields(description), " "), MaxSkillDescriptionRunes)
	return name, description
}

func extractFirstParagraphLine(body string) string {
	for _, rawLine := range strings.Split(body, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" || strings.HasPrefix(line, "#") || line == "---" || strings.HasPrefix(line, "```") {
			continue
		}
		line = strings.TrimLeft(line, ">-* ")
		line = strings.TrimSpace(line)
		if line != "" {
			return line
		}
	}
	return ""
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return strings.TrimSpace(string(r[:maxRunes])) + "..."
}

func readRegularFileBounded(filePath string, maxBytes int64) ([]byte, error) {
	info, err := os.Lstat(filePath)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: symlink not permitted at %q", ErrInvalidInput, filePath)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%w: non-regular file not permitted at %q", ErrInvalidInput, filePath)
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("%w: file %q exceeds %d byte limit", ErrInvalidInput, filepath.Base(filePath), maxBytes)
	}
	f, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%w: file %q exceeds %d byte limit", ErrInvalidInput, filepath.Base(filePath), maxBytes)
	}
	return data, nil
}

// scanCoworkerSkillsDir walks <coworkerDir>/skills/ using Lstat-only symlink-free checks,
// enforcing all private skill limits and collecting both UI summaries and hash entries.
func scanCoworkerSkillsDir(coworkerDir string) ([]protocol.CoworkerSkillSummary, []skillHashEntry, error) {
	skillsDir := filepath.Join(coworkerDir, coworkerSkillsDirName)
	info, err := os.Lstat(skillsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil, nil
		}
		return nil, nil, fmt.Errorf("stat coworker skills dir: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, nil, fmt.Errorf("%w: symlink not permitted for coworker skills directory", ErrInvalidInput)
	}
	if !info.IsDir() {
		return nil, nil, fmt.Errorf("%w: coworker skills path is not a directory", ErrInvalidInput)
	}
	if err := ensureContainedPath(coworkerDir, skillsDir); err != nil {
		return nil, nil, err
	}

	entries, err := os.ReadDir(skillsDir)
	if err != nil {
		return nil, nil, fmt.Errorf("read coworker skills dir: %w", err)
	}

	summaries := make([]protocol.CoworkerSkillSummary, 0, len(entries))
	hashEntries := make([]skillHashEntry, 0)

	for _, entry := range entries {
		dirName := entry.Name()
		if dirName == ".DS_Store" {
			continue
		}
		entryPath := filepath.Join(skillsDir, dirName)
		entryInfo, lerr := os.Lstat(entryPath)
		if lerr != nil {
			return nil, nil, fmt.Errorf("lstat skill entry %q: %w", dirName, lerr)
		}
		if entryInfo.Mode()&os.ModeSymlink != 0 {
			return nil, nil, fmt.Errorf("%w: symlink not permitted inside coworker skills/: %q", ErrInvalidInput, dirName)
		}
		if !entryInfo.IsDir() {
			return nil, nil, fmt.Errorf("%w: unexpected file %q directly under coworker skills/ (expected <skill-name>/SKILL.md)", ErrInvalidInput, dirName)
		}
		if err := ValidateSkillName(dirName); err != nil {
			return nil, nil, err
		}
		if len(summaries) >= MaxCoworkerPrivateSkills {
			return nil, nil, fmt.Errorf("%w: coworker private skills exceed maximum of %d", ErrInvalidInput, MaxCoworkerPrivateSkills)
		}
		if err := ensureContainedPath(coworkerDir, entryPath); err != nil {
			return nil, nil, err
		}

		summary, files, serr := scanSingleSkillDir(coworkerDir, entryPath, dirName)
		if serr != nil {
			return nil, nil, serr
		}
		summaries = append(summaries, summary)
		hashEntries = append(hashEntries, files...)
	}

	sort.Slice(summaries, func(i, j int) bool {
		return summaries[i].DirName < summaries[j].DirName
	})
	sort.Slice(hashEntries, func(i, j int) bool {
		return hashEntries[i].relPath < hashEntries[j].relPath
	})
	return summaries, hashEntries, nil
}

func scanSingleSkillDir(coworkerDir, skillDir, dirName string) (protocol.CoworkerSkillSummary, []skillHashEntry, error) {
	var (
		fileCount  int
		totalBytes int64
		maxModTime int64
		relFiles   []string
		hashItems  []skillHashEntry
		skillMDBuf []byte
		hasSkillMD bool
	)

	var walk func(absDir, relPrefix string, depth int) error
	walk = func(absDir, relPrefix string, depth int) error {
		if depth > maxSkillWalkDepth {
			return fmt.Errorf("%w: skill %q directory nesting exceeds maximum depth", ErrInvalidInput, dirName)
		}
		entries, err := os.ReadDir(absDir)
		if err != nil {
			return fmt.Errorf("read skill dir %q: %w", dirName, err)
		}
		for _, entry := range entries {
			name := entry.Name()
			if name == ".DS_Store" {
				continue
			}
			fullPath := filepath.Join(absDir, name)
			info, lerr := os.Lstat(fullPath)
			if lerr != nil {
				return fmt.Errorf("lstat %q in skill %q: %w", name, dirName, lerr)
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return fmt.Errorf("%w: symlink not permitted in skill %q: %q", ErrInvalidInput, dirName, name)
			}
			if err := ensureContainedPath(coworkerDir, fullPath); err != nil {
				return err
			}
			rel := name
			if relPrefix != "" {
				rel = path.Join(relPrefix, name)
			}
			if info.IsDir() {
				if err := walk(fullPath, rel, depth+1); err != nil {
					return err
				}
				continue
			}
			if !info.Mode().IsRegular() {
				return fmt.Errorf("%w: non-regular file not permitted in skill %q: %q", ErrInvalidInput, dirName, rel)
			}
			fileCount++
			if fileCount > MaxSkillDirFiles {
				return fmt.Errorf("%w: skill %q exceeds maximum of %d files", ErrInvalidInput, dirName, MaxSkillDirFiles)
			}
			if rel == skillMDFileName && info.Size() > MaxSkillMDBytes {
				return fmt.Errorf("%w: skill %q %s exceeds %d byte limit", ErrInvalidInput, dirName, skillMDFileName, MaxSkillMDBytes)
			}
			totalBytes += info.Size()
			if totalBytes > MaxSkillDirTotalBytes {
				return fmt.Errorf("%w: skill %q exceeds maximum total size of %d bytes", ErrInvalidInput, dirName, MaxSkillDirTotalBytes)
			}
			remaining := int64(MaxSkillDirTotalBytes) - (totalBytes - info.Size())
			maxRead := remaining
			if rel == skillMDFileName && maxRead > MaxSkillMDBytes {
				maxRead = MaxSkillMDBytes
			}
			data, rerr := readRegularFileBounded(fullPath, maxRead)
			if rerr != nil {
				return fmt.Errorf("read %q in skill %q: %w", rel, dirName, rerr)
			}
			if actual := int64(len(data)); actual != info.Size() {
				totalBytes += actual - info.Size()
				if totalBytes > MaxSkillDirTotalBytes {
					return fmt.Errorf("%w: skill %q exceeds maximum total size of %d bytes", ErrInvalidInput, dirName, MaxSkillDirTotalBytes)
				}
			}
			if mt := info.ModTime().Unix(); mt > maxModTime {
				maxModTime = mt
			}
			if rel == skillMDFileName {
				hasSkillMD = true
				skillMDBuf = data
			}
			relFiles = append(relFiles, rel)
			hashItems = append(hashItems, skillHashEntry{
				relPath: path.Join(dirName, rel),
				data:    data,
			})
		}
		return nil
	}

	if err := walk(skillDir, "", 0); err != nil {
		return protocol.CoworkerSkillSummary{}, nil, err
	}
	if !hasSkillMD {
		return protocol.CoworkerSkillSummary{}, nil, fmt.Errorf("%w: skill %q is missing required %s", ErrInvalidInput, dirName, skillMDFileName)
	}
	sort.Strings(relFiles)
	name, desc := parseSkillFrontmatter(dirName, skillMDBuf)
	return protocol.CoworkerSkillSummary{
		DirName:     dirName,
		Name:        name,
		Description: desc,
		FileCount:   fileCount,
		TotalBytes:  totalBytes,
		Files:       relFiles,
		UpdatedAt:   maxModTime,
	}, hashItems, nil
}

// verifyNoSymlinkPathComponents verifies every path component strictly beneath baseDir
// down to targetPath is not a symlink.
func verifyNoSymlinkPathComponents(baseDir, targetPath string) error {
	rel, err := filepath.Rel(baseDir, targetPath)
	if err != nil {
		return fmt.Errorf("%w: resolve path: %v", ErrInvalidInput, err)
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("%w: path escapes base directory", ErrInvalidInput)
	}
	cur := baseDir
	for _, seg := range strings.Split(filepath.ToSlash(rel), "/") {
		if seg == "" || seg == "." {
			continue
		}
		cur = filepath.Join(cur, seg)
		info, lerr := os.Lstat(cur)
		if lerr != nil {
			return lerr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("%w: symlink not permitted at %q", ErrInvalidInput, seg)
		}
	}
	return nil
}

// --- Roster Private Skills Methods ---

// ListSkills returns all private skills stored in <coworkerDir>/skills/.
func (r *Roster) ListSkills(scopeRoot, id string) (normScope, skillsDir string, skills []protocol.CoworkerSkillSummary, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	normScope, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return "", "", nil, err
	}
	skillsDir, skills, err = listSkillsInDirLocked(dir)
	if err != nil {
		return "", "", nil, err
	}
	return normScope, skillsDir, skills, nil
}

func listSkillsInDirLocked(dir string) (skillsDir string, skills []protocol.CoworkerSkillSummary, err error) {
	skillsDir = filepath.Join(dir, coworkerSkillsDirName)
	summaries, _, err := scanCoworkerSkillsDir(dir)
	if err != nil {
		return "", nil, err
	}
	if summaries == nil {
		summaries = []protocol.CoworkerSkillSummary{}
	}
	return skillsDir, summaries, nil
}

// GetSkill reads a single private skill file (defaulting relPath to "SKILL.md"),
// enforcing symlink rejection, 256 KiB read cap, and non-binary text validation.
func (r *Roster) GetSkill(scopeRoot, id, skillName, relPath string) (protocol.CoworkerSkillDetail, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	_, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return protocol.CoworkerSkillDetail{}, err
	}
	return getSkillInDirLocked(dir, skillName, relPath)
}

func getSkillInDirLocked(dir, skillName, relPath string) (protocol.CoworkerSkillDetail, error) {
	if err := ValidateSkillName(skillName); err != nil {
		return protocol.CoworkerSkillDetail{}, err
	}
	cleanRel, err := ValidateSkillRelPath(relPath)
	if err != nil {
		return protocol.CoworkerSkillDetail{}, err
	}

	skillsDir := filepath.Join(dir, coworkerSkillsDirName)
	skillDir := filepath.Join(skillsDir, skillName)
	if err := verifyNoSymlinkPathComponents(dir, skillDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return protocol.CoworkerSkillDetail{}, fmt.Errorf("%w: skill %q", ErrNotFound, skillName)
		}
		return protocol.CoworkerSkillDetail{}, err
	}
	if err := ensureContainedPath(dir, skillDir); err != nil {
		return protocol.CoworkerSkillDetail{}, err
	}
	summary, _, err := scanSingleSkillDir(dir, skillDir, skillName)
	if err != nil {
		return protocol.CoworkerSkillDetail{}, err
	}

	targetPath := filepath.Join(skillDir, filepath.FromSlash(cleanRel))
	if err := verifyNoSymlinkPathComponents(dir, targetPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return protocol.CoworkerSkillDetail{}, fmt.Errorf("%w: file %q in skill %q", ErrNotFound, cleanRel, skillName)
		}
		return protocol.CoworkerSkillDetail{}, err
	}
	if err := ensureContainedPath(skillDir, targetPath); err != nil {
		return protocol.CoworkerSkillDetail{}, err
	}
	data, err := readRegularFileBounded(targetPath, MaxSkillReadFileBytes)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return protocol.CoworkerSkillDetail{}, fmt.Errorf("%w: file %q in skill %q", ErrNotFound, cleanRel, skillName)
		}
		return protocol.CoworkerSkillDetail{}, err
	}
	if bytes.IndexByte(data, 0) >= 0 || !utf8.Valid(data) {
		return protocol.CoworkerSkillDetail{}, fmt.Errorf("%w: binary file %q cannot be read as skill text", ErrInvalidInput, cleanRel)
	}

	return protocol.CoworkerSkillDetail{
		Summary: summary,
		RelPath: cleanRel,
		Content: string(data),
	}, nil
}

// DeleteSkill safely deletes <coworkerDir>/skills/<skillName> after verifying zero symlinks,
// and reloads the Coworker summary (recomputing ConfigHash & PrivateSkillCount).
func (r *Roster) DeleteSkill(scopeRoot, id, skillName string) (protocol.CoworkerSummary, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if err := ValidateSkillName(skillName); err != nil {
		return protocol.CoworkerSummary{}, err
	}
	normScope, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return protocol.CoworkerSummary{}, err
	}
	skillsDir := filepath.Join(dir, coworkerSkillsDirName)
	targetDir := filepath.Join(skillsDir, skillName)
	if err := verifyNoSymlinkPathComponents(dir, targetDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return protocol.CoworkerSummary{}, fmt.Errorf("%w: skill %q", ErrNotFound, skillName)
		}
		return protocol.CoworkerSummary{}, err
	}
	info, err := os.Lstat(targetDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return protocol.CoworkerSummary{}, fmt.Errorf("%w: skill %q", ErrNotFound, skillName)
		}
		return protocol.CoworkerSummary{}, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return protocol.CoworkerSummary{}, fmt.Errorf("%w: refusing to delete symlink or non-directory %q", ErrInvalidInput, skillName)
	}
	if err := ensureContainedPath(skillsDir, targetDir); err != nil {
		return protocol.CoworkerSummary{}, err
	}
	if err := os.RemoveAll(targetDir); err != nil {
		return protocol.CoworkerSummary{}, fmt.Errorf("delete coworker skill %q: %w", skillName, err)
	}

	detail, err := r.loadCoworkerLocked(normScope, id, dir)
	if err != nil {
		return protocol.CoworkerSummary{}, err
	}
	return detail.Summary, nil
}

// --- Manager RPC & UDS Service Methods for Private Skills ---

func (m *Manager) ListCoworkerSkills(_ context.Context, req protocol.ListCoworkerSkillsRequest) (*protocol.ListCoworkerSkillsResponse, error) {
	normScope, skillsDir, skills, err := m.roster.ListSkills(req.ScopeRoot, req.ID)
	if err != nil {
		return nil, err
	}
	return &protocol.ListCoworkerSkillsResponse{
		ID:        strings.TrimSpace(req.ID),
		ScopeRoot: normScope,
		SkillsDir: skillsDir,
		Skills:    skills,
	}, nil
}

func (m *Manager) GetCoworkerSkill(_ context.Context, req protocol.GetCoworkerSkillRequest) (*protocol.GetCoworkerSkillResponse, error) {
	detail, err := m.roster.GetSkill(req.ScopeRoot, req.ID, req.SkillName, req.RelPath)
	if err != nil {
		return nil, err
	}
	return &protocol.GetCoworkerSkillResponse{Skill: detail}, nil
}

func (m *Manager) DeleteCoworkerSkill(_ context.Context, req protocol.DeleteCoworkerSkillRequest) (*protocol.DeleteCoworkerSkillResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	summary, err := m.roster.DeleteSkill(req.ScopeRoot, req.ID, req.SkillName)
	if err != nil {
		return nil, err
	}
	m.attachPendingMemoryCount(&summary)
	m.emitRosterUpdated(summary.ScopeRoot)
	return &protocol.DeleteCoworkerSkillResponse{
		OK:       true,
		Coworker: summary,
	}, nil
}

// CoworkerSkillInput carries a read-only UDS skill request from a Workroom member CLI.
type CoworkerSkillInput struct {
	Action  string `json:"action"` // "list" | "read"
	Name    string `json:"name,omitempty"`
	RelPath string `json:"relpath,omitempty"`
}

// CoworkerSkillResult is returned by CoworkerSkillOp over coworker.sock.
type CoworkerSkillResult struct {
	SkillsDir string                          `json:"skills_dir,omitempty"`
	Skills    []protocol.CoworkerSkillSummary `json:"skills,omitempty"`
	Skill     *protocol.CoworkerSkillDetail   `json:"skill,omitempty"`
}

// CoworkerSkillOp serves read-only private skill listing/reading strictly scoped
// to the authenticated caller's own (member.ScopeRoot, auth.coworkerID).
func (m *Manager) CoworkerSkillOp(roomID, coworkerID string, in CoworkerSkillInput) (CoworkerSkillResult, error) {
	member, err := m.store.GetWorkroomMember(roomID, coworkerID)
	if err != nil {
		return CoworkerSkillResult{}, err
	}
	action := strings.ToLower(strings.TrimSpace(in.Action))
	if action == "" {
		action = "list"
	}
	switch action {
	case "list":
		skillsDir, skills, err := m.listMemberPrivateSkills(roomID, member)
		if err != nil {
			return CoworkerSkillResult{}, err
		}
		return CoworkerSkillResult{
			SkillsDir: skillsDir,
			Skills:    skills,
		}, nil
	case "read":
		name := strings.TrimSpace(in.Name)
		if name == "" {
			return CoworkerSkillResult{}, fmt.Errorf("%w: skill name is required", ErrInvalidInput)
		}
		detail, err := m.getMemberPrivateSkill(roomID, member, name, in.RelPath)
		if err != nil {
			return CoworkerSkillResult{}, err
		}
		return CoworkerSkillResult{Skill: &detail}, nil
	default:
		return CoworkerSkillResult{}, fmt.Errorf("%w: unsupported skill action %q (want list or read)", ErrInvalidInput, in.Action)
	}
}
