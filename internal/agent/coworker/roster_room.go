package coworker

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// roomCoworkersBaseDirLocked resolves and validates <globalDir>/workrooms/<roomID>/coworkers,
// rejecting any symlink escape outside <globalDir>/workrooms/<roomID>.
func (r *Roster) roomCoworkersBaseDirLocked(roomID string) (roomDir string, baseDir string, err error) {
	if err := ValidateRoomID(roomID); err != nil {
		return "", "", err
	}
	workroomsRoot := filepath.Join(r.globalDir, "workrooms")
	if err := ensureContainedPath(r.globalDir, workroomsRoot); err != nil {
		return "", "", err
	}
	if info, lerr := os.Lstat(workroomsRoot); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", "", fmt.Errorf("%w: workrooms directory must not be a symlink", ErrInvalidInput)
		}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return "", "", fmt.Errorf("stat workrooms dir: %w", lerr)
	}

	roomDir = filepath.Join(workroomsRoot, roomID)
	if err := ensureContainedPath(workroomsRoot, roomDir); err != nil {
		return "", "", err
	}
	if info, lerr := os.Lstat(roomDir); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", "", fmt.Errorf("%w: workroom directory must not be a symlink", ErrInvalidInput)
		}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return "", "", fmt.Errorf("stat workroom dir: %w", lerr)
	}

	baseDir = filepath.Join(roomDir, "coworkers")
	if err := ensureContainedPath(roomDir, baseDir); err != nil {
		return "", "", err
	}
	if info, lerr := os.Lstat(baseDir); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", "", fmt.Errorf("%w: room coworkers directory must not be a symlink", ErrInvalidInput)
		}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return "", "", fmt.Errorf("stat room coworkers dir: %w", lerr)
	}
	return roomDir, baseDir, nil
}

// RoomCoworkerDir resolves and validates <globalDir>/workrooms/<roomID>/coworkers/<id>.
func (r *Roster) RoomCoworkerDir(roomID, id string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.roomCoworkerDirLocked(roomID, id)
}

func (r *Roster) roomCoworkerDirLocked(roomID, id string) (string, error) {
	if err := ValidateCoworkerID(id); err != nil {
		return "", err
	}
	roomDir, baseDir, err := r.roomCoworkersBaseDirLocked(roomID)
	if err != nil {
		return "", err
	}
	targetDir := filepath.Join(baseDir, id)
	if err := ensureContainedPath(roomDir, targetDir); err != nil {
		return "", err
	}
	if err := ensureContainedPath(baseDir, targetDir); err != nil {
		return "", err
	}
	if info, lerr := os.Lstat(targetDir); lerr == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return "", fmt.Errorf("%w: room coworker directory must not be a symlink", ErrInvalidInput)
		}
	} else if !errors.Is(lerr, os.ErrNotExist) {
		return "", fmt.Errorf("stat room coworker dir: %w", lerr)
	}
	return targetDir, nil
}

func (r *Roster) existingRoomCoworkerDirLocked(roomID, id string) (string, error) {
	dir, err := r.roomCoworkerDirLocked(roomID, id)
	if err != nil {
		return "", err
	}
	if _, err := os.Stat(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("%w: room coworker %q", ErrNotFound, id)
		}
		return "", err
	}
	return dir, nil
}

func validateAndNormalizeRoomCoworkerDetail(roomID string, detail protocol.CoworkerDetail) (protocol.CoworkerDetail, error) {
	origin := strings.TrimSpace(detail.Summary.OriginRoomID)
	if origin != roomID {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: room coworker %q origin_room_id %q does not match workroom %q", ErrForbidden, detail.Summary.ID, origin, roomID)
	}
	detail.Summary.ScopeRoot = ""
	detail.Summary.Ephemeral = true
	// Ephemeral room coworkers are implicitly trusted strictly within their own roomID
	// (unless a validation error occurred while scanning private skills).
	if detail.Summary.ValidationError == "" {
		detail.Summary.TrustStatus = TrustStatusTrusted
	}
	return detail, nil
}

// ListRoomCoworkers lists all ephemeral coworker blueprints scoped strictly to roomID.
func (r *Roster) ListRoomCoworkers(roomID string) ([]protocol.CoworkerSummary, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	roomDir, baseDir, err := r.roomCoworkersBaseDirLocked(roomID)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []protocol.CoworkerSummary{}, nil
		}
		return nil, fmt.Errorf("read room coworkers dir: %w", err)
	}
	out := make([]protocol.CoworkerSummary, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if ValidateCoworkerID(name) != nil {
			continue
		}
		dir := filepath.Join(baseDir, name)
		if ensureContainedPath(roomDir, dir) != nil || ensureContainedPath(baseDir, dir) != nil {
			continue
		}
		info, lerr := os.Lstat(dir)
		if lerr != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			continue
		}
		detail, loadErr := r.loadCoworkerLocked("", name, dir)
		if loadErr != nil {
			out = append(out, protocol.CoworkerSummary{
				ID:              name,
				Name:            name,
				OriginRoomID:    roomID,
				Ephemeral:       true,
				TrustStatus:     TrustStatusUntrusted,
				ValidationError: loadErr.Error(),
				UpdatedAt:       info.ModTime().Unix(),
			})
			continue
		}
		detail, verr := validateAndNormalizeRoomCoworkerDetail(roomID, detail)
		if verr != nil {
			continue
		}
		out = append(out, detail.Summary)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

// GetRoomCoworker loads a room-scoped ephemeral coworker blueprint from roomID.
func (r *Roster) GetRoomCoworker(roomID, id string) (protocol.CoworkerDetail, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.existingRoomCoworkerDirLocked(roomID, id)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	detail, err := r.loadCoworkerLocked("", id, dir)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	return validateAndNormalizeRoomCoworkerDetail(roomID, detail)
}

// CreateRoomCoworker atomically writes an ephemeral coworker blueprint under
// <globalDir>/workrooms/<roomID>/coworkers/<id>/.
func (r *Roster) CreateRoomCoworker(roomID string, req protocol.CreateCoworkerRequest, createdBy string) (protocol.CoworkerDetail, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.roomCoworkerDirLocked(roomID, req.ID)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	req.ScopeRoot = ""
	detail, err := r.createCoworkerInDirLocked("", dir, req, coworkerBlueprintMeta{
		CreatedBy:    strings.TrimSpace(createdBy),
		OriginRoomID: roomID,
		Ephemeral:    true,
	})
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	return validateAndNormalizeRoomCoworkerDetail(roomID, detail)
}

// UpdateRoomCoworker atomically updates an existing room-scoped ephemeral coworker blueprint.
func (r *Roster) UpdateRoomCoworker(roomID string, req protocol.UpdateCoworkerRequest) (protocol.CoworkerDetail, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.existingRoomCoworkerDirLocked(roomID, req.ID)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	req.ScopeRoot = ""
	detail, err := r.updateCoworkerInDirLocked("", dir, req)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	return validateAndNormalizeRoomCoworkerDetail(roomID, detail)
}

// DeleteRoomCoworker removes an ephemeral coworker blueprint directory from roomID.
func (r *Roster) DeleteRoomCoworker(roomID, id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.existingRoomCoworkerDirLocked(roomID, id)
	if err != nil {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return fmt.Errorf("delete room coworker dir: %w", err)
	}
	return nil
}

// ReadRoomCoworkerMemory reads MEMORY.md for a room-scoped ephemeral coworker.
func (r *Roster) ReadRoomCoworkerMemory(roomID, id string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.existingRoomCoworkerDirLocked(roomID, id)
	if err != nil {
		return "", err
	}
	return r.readMemoryInDirLocked(dir)
}

// AppendRoomCoworkerMemoryWithPrev appends an entry to an ephemeral coworker's MEMORY.md.
func (r *Roster) AppendRoomCoworkerMemoryWithPrev(roomID, id, entry string) (string, string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.existingRoomCoworkerDirLocked(roomID, id)
	if err != nil {
		return "", "", err
	}
	return r.appendMemoryInDirLocked(dir, entry)
}

// ReplaceRoomCoworkerMemory CAS-replaces an ephemeral coworker's MEMORY.md.
func (r *Roster) ReplaceRoomCoworkerMemory(roomID, id, expectedHash, newContent string) (string, string, string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.existingRoomCoworkerDirLocked(roomID, id)
	if err != nil {
		return "", "", "", err
	}
	return r.replaceMemoryInDirLocked(dir, expectedHash, newContent)
}

// ListRoomCoworkerSkills lists private skills for an ephemeral room coworker.
func (r *Roster) ListRoomCoworkerSkills(roomID, id string) (string, []protocol.CoworkerSkillSummary, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.existingRoomCoworkerDirLocked(roomID, id)
	if err != nil {
		return "", nil, err
	}
	return listSkillsInDirLocked(dir)
}

// GetRoomCoworkerSkill reads a private skill file for an ephemeral room coworker.
func (r *Roster) GetRoomCoworkerSkill(roomID, id, skillName, relPath string) (protocol.CoworkerSkillDetail, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	dir, err := r.existingRoomCoworkerDirLocked(roomID, id)
	if err != nil {
		return protocol.CoworkerSkillDetail{}, err
	}
	return getSkillInDirLocked(dir, skillName, relPath)
}

// --- Manager Unified Member Blueprint/Memory/Skills Helpers ---

// loadMemberBlueprint loads a member's blueprint seamlessly whether ephemeral
// (room-scoped) or global/repo-local.
func (m *Manager) loadMemberBlueprint(roomID string, member protocol.WorkroomMember) (protocol.CoworkerDetail, error) {
	if member.Ephemeral {
		return m.roster.GetRoomCoworker(roomID, member.CoworkerID)
	}
	return m.roster.Get(member.ScopeRoot, member.CoworkerID)
}

func (m *Manager) memberBlueprintDir(roomID string, member protocol.WorkroomMember) (string, error) {
	if member.Ephemeral {
		return m.roster.RoomCoworkerDir(roomID, member.CoworkerID)
	}
	_, dir, err := m.roster.CoworkerDir(member.ScopeRoot, member.CoworkerID)
	return dir, err
}

func (m *Manager) listMemberPrivateSkills(roomID string, member protocol.WorkroomMember) (string, []protocol.CoworkerSkillSummary, error) {
	if member.Ephemeral {
		return m.roster.ListRoomCoworkerSkills(roomID, member.CoworkerID)
	}
	_, skillsDir, skills, err := m.roster.ListSkills(member.ScopeRoot, member.CoworkerID)
	return skillsDir, skills, err
}

func (m *Manager) getMemberPrivateSkill(roomID string, member protocol.WorkroomMember, name, relPath string) (protocol.CoworkerSkillDetail, error) {
	if member.Ephemeral {
		return m.roster.GetRoomCoworkerSkill(roomID, member.CoworkerID, name, relPath)
	}
	return m.roster.GetSkill(member.ScopeRoot, member.CoworkerID, name, relPath)
}

func (m *Manager) readMemberMemory(roomID string, member protocol.WorkroomMember) (string, error) {
	if member.Ephemeral {
		return m.roster.ReadRoomCoworkerMemory(roomID, member.CoworkerID)
	}
	return m.roster.ReadMemory(member.ScopeRoot, member.CoworkerID)
}

func (m *Manager) appendMemberMemoryWithPrev(roomID string, member protocol.WorkroomMember, entry string) (string, string, error) {
	if member.Ephemeral {
		return m.roster.AppendRoomCoworkerMemoryWithPrev(roomID, member.CoworkerID, entry)
	}
	return m.roster.AppendMemoryWithPrev(member.ScopeRoot, member.CoworkerID, entry)
}

func (m *Manager) replaceMemberMemory(roomID string, member protocol.WorkroomMember, expectedHash, content string) (string, string, string, error) {
	if member.Ephemeral {
		return m.roster.ReplaceRoomCoworkerMemory(roomID, member.CoworkerID, expectedHash, content)
	}
	return m.roster.ReplaceMemory(member.ScopeRoot, member.CoworkerID, expectedHash, content)
}
