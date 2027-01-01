package coworker

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"gopkg.in/yaml.v3"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	coworkerConfigFile     = "coworker.yaml"
	coworkerSoulFile       = "SOUL.md"
	coworkerMemoryFile     = "MEMORY.md"
	coworkerMemoryPrevFile = "MEMORY.md.prev"

	MaxCoworkerSkills      = 64
	MaxCoworkerSkillLength = 64
)

type coworkerYAMLConfig struct {
	ID           string                  `yaml:"id"`
	Name         string                  `yaml:"name"`
	Title        string                  `yaml:"title,omitempty"`
	Avatar       string                  `yaml:"avatar,omitempty"`
	Color        string                  `yaml:"color,omitempty"`
	Description  string                  `yaml:"description,omitempty"`
	Runtime      coworkerYAMLRuntime     `yaml:"runtime"`
	Permissions  coworkerYAMLPermissions `yaml:"permissions,omitempty"`
	Skills       []string                `yaml:"skills,omitempty"`
	CreatedBy    string                  `yaml:"created_by,omitempty"`
	OriginRoomID string                  `yaml:"origin_room_id,omitempty"`
	Ephemeral    bool                    `yaml:"ephemeral,omitempty"`
}

type coworkerBlueprintMeta struct {
	CreatedBy    string
	OriginRoomID string
	Ephemeral    bool
}

type coworkerYAMLRuntime struct {
	CLI       string `yaml:"cli"`
	Model     string `yaml:"model,omitempty"`
	Effort    string `yaml:"effort,omitempty"`
	AgentMode string `yaml:"agent_mode,omitempty"`
}

type coworkerYAMLPermissions struct {
	CLIPermission string `yaml:"cli_permission,omitempty"`
}

// Roster manages global (~/.hydra/coworkers/) and repo-local (<project>/.hydra/coworkers/)
// Coworker blueprints along with Owner trust verification via Store.
type Roster struct {
	globalDir string
	store     *Store
	policy    *fspolicy.Policy
	mu        sync.Mutex
}

// NewRoster creates a Roster rooted at globalDir (defaulting to ~/.hydra if empty).
// store is optional (required for repo-local trust verification); policy is optional
// (recommended to enforce allowed workspace roots for repo-local scope roots).
func NewRoster(globalDir string, store *Store, policy *fspolicy.Policy) *Roster {
	dir := strings.TrimSpace(globalDir)
	if dir == "" {
		if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
			dir = filepath.Join(home, ".hydra")
		} else {
			dir = ".hydra"
		}
	}
	return &Roster{
		globalDir: filepath.Clean(dir),
		store:     store,
		policy:    policy,
	}
}

// UpdatePolicy hot-swaps the filesystem policy enforced for repo-local scope roots.
func (r *Roster) UpdatePolicy(p *fspolicy.Policy) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.policy = p
	r.mu.Unlock()
}

// GlobalDir returns the base global Hydra directory (e.g. ~/.hydra).
func (r *Roster) GlobalDir() string {
	return r.globalDir
}

// GlobalCoworkersDir returns the global coworkers roster directory (<GlobalDir>/coworkers).
func (r *Roster) GlobalCoworkersDir() string {
	return filepath.Join(r.globalDir, "coworkers")
}

func (r *Roster) scopeBaseDir(scopeRoot string) (normScope string, rootDir string, baseDir string, err error) {
	normScope, err = NormalizeScopeRoot(scopeRoot, r.policy)
	if err != nil {
		return "", "", "", err
	}
	if normScope == "" {
		rootDir = r.globalDir
		baseDir = r.GlobalCoworkersDir()
	} else {
		rootDir = normScope
		baseDir = filepath.Join(normScope, ".hydra", "coworkers")
	}
	if err := ensureContainedPath(rootDir, baseDir); err != nil {
		return "", "", "", err
	}
	return normScope, rootDir, baseDir, nil
}

// CoworkerDir resolves and validates the directory path for a coworker blueprint,
// rejecting symlink escapes outside the scope root and its coworkers directory.
func (r *Roster) CoworkerDir(scopeRoot, id string) (string, string, error) {
	if err := ValidateCoworkerID(id); err != nil {
		return "", "", err
	}
	normScope, rootDir, baseDir, err := r.scopeBaseDir(scopeRoot)
	if err != nil {
		return "", "", err
	}
	targetDir := filepath.Join(baseDir, id)
	if err := ensureContainedPath(rootDir, targetDir); err != nil {
		return "", "", err
	}
	if err := ensureContainedPath(baseDir, targetDir); err != nil {
		return "", "", err
	}
	return normScope, targetDir, nil
}

func (r *Roster) existingCoworkerDirLocked(scopeRoot, id string) (normScope, dir string, err error) {
	normScope, dir, err = r.CoworkerDir(scopeRoot, id)
	if err != nil {
		return "", "", err
	}
	if _, err := os.Stat(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", fmt.Errorf("%w: coworker %q", ErrNotFound, id)
		}
		return "", "", err
	}
	return normScope, dir, nil
}

// List discovers all Coworker blueprints in the global roster and any provided repo-local scopeRoots.
func (r *Roster) List(scopeRoots []string) ([]protocol.CoworkerSummary, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	results := make([]protocol.CoworkerSummary, 0)
	globalItems, err := r.listScopeLocked("")
	if err != nil {
		return nil, err
	}
	results = append(results, globalItems...)

	seenScopes := make(map[string]struct{}, len(scopeRoots))
	for _, rawScope := range scopeRoots {
		if strings.TrimSpace(rawScope) == "" {
			continue
		}
		normScope, err := NormalizeScopeRoot(rawScope, r.policy)
		if err != nil {
			return nil, err
		}
		if _, dup := seenScopes[normScope]; dup {
			continue
		}
		seenScopes[normScope] = struct{}{}
		repoItems, err := r.listScopeLocked(normScope)
		if err != nil {
			return nil, err
		}
		results = append(results, repoItems...)
	}

	sort.Slice(results, func(i, j int) bool {
		if results[i].ScopeRoot != results[j].ScopeRoot {
			return results[i].ScopeRoot < results[j].ScopeRoot
		}
		return results[i].ID < results[j].ID
	})
	return results, nil
}

// ListScope discovers all Coworker blueprints strictly within a single normalized
// scope ("" for global or canonical project root path).
func (r *Roster) ListScope(scopeRoot string) ([]protocol.CoworkerSummary, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	normScope, err := NormalizeScopeRoot(scopeRoot, r.policy)
	if err != nil {
		return nil, err
	}
	items, err := r.listScopeLocked(normScope)
	if err != nil {
		return nil, err
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i].ID < items[j].ID
	})
	return items, nil
}

func (r *Roster) listScopeLocked(normScope string) ([]protocol.CoworkerSummary, error) {
	var rootDir, baseDir string
	if normScope == "" {
		rootDir = r.globalDir
		baseDir = r.GlobalCoworkersDir()
	} else {
		rootDir = normScope
		baseDir = filepath.Join(normScope, ".hydra", "coworkers")
	}

	if err := ensureContainedPath(rootDir, baseDir); err != nil {
		return nil, err
	}

	entries, err := os.ReadDir(baseDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("read coworkers dir %s: %w", baseDir, err)
	}

	out := make([]protocol.CoworkerSummary, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if err := ValidateCoworkerID(name); err != nil {
			continue
		}
		dir := filepath.Join(baseDir, name)
		if err := ensureContainedPath(rootDir, dir); err != nil {
			continue
		}
		if err := ensureContainedPath(baseDir, dir); err != nil {
			continue
		}
		info, statErr := os.Stat(dir)
		if statErr != nil || !info.IsDir() {
			continue
		}
		detail, loadErr := r.loadCoworkerLocked(normScope, name, dir)
		if loadErr != nil {
			out = append(out, protocol.CoworkerSummary{
				ID:              name,
				ScopeRoot:       normScope,
				Name:            name,
				TrustStatus:     TrustStatusUntrusted,
				ValidationError: loadErr.Error(),
				UpdatedAt:       info.ModTime().Unix(),
			})
			continue
		}
		out = append(out, detail.Summary)
	}
	return out, nil
}

// Get loads a single Coworker blueprint (summary + SOUL.md + MEMORY.md).
func (r *Roster) Get(scopeRoot, id string) (protocol.CoworkerDetail, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	normScope, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	return r.loadCoworkerLocked(normScope, id, dir)
}

func (r *Roster) loadCoworkerLocked(normScope, id, dir string) (protocol.CoworkerDetail, error) {
	yamlPath := filepath.Join(dir, coworkerConfigFile)
	soulPath := filepath.Join(dir, coworkerSoulFile)
	memoryPath := filepath.Join(dir, coworkerMemoryFile)

	for _, p := range []string{yamlPath, soulPath, memoryPath} {
		if err := ensureContainedPath(dir, p); err != nil {
			return protocol.CoworkerDetail{}, err
		}
		if info, lerr := os.Lstat(p); lerr == nil {
			if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
				return protocol.CoworkerDetail{}, fmt.Errorf("%w: symlink or non-regular file not permitted at %s", ErrInvalidInput, filepath.Base(p))
			}
		} else if !errors.Is(lerr, os.ErrNotExist) {
			return protocol.CoworkerDetail{}, fmt.Errorf("lstat %s: %w", filepath.Base(p), lerr)
		}
	}

	yamlBytes, err := os.ReadFile(yamlPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return protocol.CoworkerDetail{}, fmt.Errorf("%w: missing %s", ErrNotFound, coworkerConfigFile)
		}
		return protocol.CoworkerDetail{}, fmt.Errorf("read %s: %w", coworkerConfigFile, err)
	}

	var cfg coworkerYAMLConfig
	if err := yaml.Unmarshal(yamlBytes, &cfg); err != nil {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: parse %s: %v", ErrInvalidInput, coworkerConfigFile, err)
	}
	if cfg.ID != "" && cfg.ID != id {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: coworker.yaml id %q does not match directory %q", ErrInvalidInput, cfg.ID, id)
	}
	cfg.ID = id
	if strings.TrimSpace(cfg.Name) == "" {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: coworker name is required", ErrInvalidInput)
	}
	if strings.TrimSpace(cfg.Runtime.CLI) == "" {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: runtime.cli is required", ErrInvalidInput)
	}
	if rpcErr := guard.ValidateEffort(cfg.Runtime.Effort); rpcErr != nil {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: %s", ErrInvalidInput, rpcErr.Message)
	}
	perm, err := NormalizeCLIPermission(cfg.Permissions.CLIPermission)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}

	soulBytes, err := os.ReadFile(soulPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return protocol.CoworkerDetail{}, fmt.Errorf("read %s: %w", coworkerSoulFile, err)
	}
	memoryBytes, err := os.ReadFile(memoryPath)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return protocol.CoworkerDetail{}, fmt.Errorf("read %s: %w", coworkerMemoryFile, err)
	}

	privateSkills, skillHashFiles, skillErr := scanCoworkerSkillsDir(dir)
	var (
		configHash      string
		trustStatus     string
		validationError string
	)
	if skillErr != nil {
		// Fail closed: mark the coworker untrusted with validation_error rather than
		// crashing roster discovery or detail inspection.
		privateSkills = nil
		trustStatus = TrustStatusUntrusted
		validationError = skillErr.Error()
	} else {
		configHash = ComputeConfigHashWithSkills(yamlBytes, soulBytes, skillHashFiles)
		trustStatus, err = r.evaluateTrustLocked(normScope, id, configHash)
		if err != nil {
			return protocol.CoworkerDetail{}, err
		}
	}

	updatedAt := maxModTime(yamlPath, soulPath, memoryPath)
	for _, sk := range privateSkills {
		if sk.UpdatedAt > updatedAt {
			updatedAt = sk.UpdatedAt
		}
	}
	skills := make([]string, len(cfg.Skills))
	copy(skills, cfg.Skills)

	summary := protocol.CoworkerSummary{
		ID:          id,
		ScopeRoot:   normScope,
		Name:        strings.TrimSpace(cfg.Name),
		Title:       strings.TrimSpace(cfg.Title),
		Avatar:      strings.TrimSpace(cfg.Avatar),
		Color:       strings.TrimSpace(cfg.Color),
		Description: strings.TrimSpace(cfg.Description),
		Runtime: protocol.CoworkerRuntimeSpec{
			CLI:       strings.TrimSpace(cfg.Runtime.CLI),
			Model:     strings.TrimSpace(cfg.Runtime.Model),
			Effort:    strings.TrimSpace(cfg.Runtime.Effort),
			AgentMode: strings.TrimSpace(cfg.Runtime.AgentMode),
		},
		Permissions: protocol.CoworkerPermissionsSpec{
			CLIPermission: perm,
		},
		Skills:            skills,
		TrustStatus:       trustStatus,
		ConfigHash:        configHash,
		ValidationError:   validationError,
		SoulPreview:       SoulPreview(string(soulBytes)),
		PrivateSkillCount: len(privateSkills),
		CreatedBy:         strings.TrimSpace(cfg.CreatedBy),
		OriginRoomID:      strings.TrimSpace(cfg.OriginRoomID),
		Ephemeral:         cfg.Ephemeral,
		UpdatedAt:         updatedAt,
	}

	return protocol.CoworkerDetail{
		Summary:  summary,
		SoulMD:   string(soulBytes),
		MemoryMD: string(memoryBytes),
	}, nil
}

func (r *Roster) evaluateTrustLocked(normScope, id, configHash string) (string, error) {
	// Global Owner-managed blueprints are implicitly trusted.
	if normScope == "" {
		return TrustStatusTrusted, nil
	}
	// Repo-local blueprints strictly require an explicit matching config_hash in SQLite.
	if r.store == nil {
		return TrustStatusUntrusted, nil
	}
	rec, found, err := r.store.GetCoworkerTrust(normScope, id)
	if err != nil {
		return "", err
	}
	if !found || !rec.Trusted {
		return TrustStatusUntrusted, nil
	}
	if rec.ConfigHash != configHash {
		return TrustStatusModified, nil
	}
	return TrustStatusTrusted, nil
}

// Create writes a new Coworker blueprint atomically to disk.
func (r *Roster) Create(req protocol.CreateCoworkerRequest) (protocol.CoworkerDetail, error) {
	return r.createWithMeta(req, coworkerBlueprintMeta{})
}

// CreateWithMeta writes a new Coworker blueprint atomically to disk with explicit provenance metadata.
func (r *Roster) CreateWithMeta(req protocol.CreateCoworkerRequest, meta coworkerBlueprintMeta) (protocol.CoworkerDetail, error) {
	return r.createWithMeta(req, meta)
}

func (r *Roster) createWithMeta(req protocol.CreateCoworkerRequest, meta coworkerBlueprintMeta) (protocol.CoworkerDetail, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if err := ValidateCoworkerID(req.ID); err != nil {
		return protocol.CoworkerDetail{}, err
	}
	normScope, dir, err := r.CoworkerDir(req.ScopeRoot, req.ID)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	return r.createCoworkerInDirLocked(normScope, dir, req, meta)
}

func (r *Roster) createCoworkerInDirLocked(normScope, dir string, req protocol.CreateCoworkerRequest, meta coworkerBlueprintMeta) (protocol.CoworkerDetail, error) {
	if err := ValidateCoworkerID(req.ID); err != nil {
		return protocol.CoworkerDetail{}, err
	}
	if strings.TrimSpace(req.Name) == "" {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: name is required", ErrInvalidInput)
	}
	if strings.TrimSpace(req.Runtime.CLI) == "" {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: runtime.cli is required", ErrInvalidInput)
	}
	if rpcErr := guard.ValidateEffort(req.Runtime.Effort); rpcErr != nil {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: %s", ErrInvalidInput, rpcErr.Message)
	}
	perm, err := NormalizeCLIPermission(req.Permissions.CLIPermission)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	if len(req.SoulMD) > MaxSoulFileBytes {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: soul_md exceeds %d bytes", ErrInvalidInput, MaxSoulFileBytes)
	}
	if len(req.MemoryMD) > MaxMemoryFileBytes {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: memory_md exceeds %d bytes", ErrInvalidInput, MaxMemoryFileBytes)
	}
	skills, err := validateAndSanitizeSkills(req.Skills)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	if _, err := os.Lstat(dir); err == nil {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: coworker %q already exists", ErrConflict, req.ID)
	} else if !errors.Is(err, os.ErrNotExist) {
		return protocol.CoworkerDetail{}, err
	}

	if err := os.MkdirAll(dir, 0o700); err != nil {
		return protocol.CoworkerDetail{}, fmt.Errorf("create coworker dir: %w", err)
	}

	cfg := coworkerYAMLConfig{
		ID:          req.ID,
		Name:        strings.TrimSpace(req.Name),
		Title:       strings.TrimSpace(req.Title),
		Avatar:      strings.TrimSpace(req.Avatar),
		Color:       strings.TrimSpace(req.Color),
		Description: strings.TrimSpace(req.Description),
		Runtime: coworkerYAMLRuntime{
			CLI:       strings.TrimSpace(req.Runtime.CLI),
			Model:     strings.TrimSpace(req.Runtime.Model),
			Effort:    strings.TrimSpace(req.Runtime.Effort),
			AgentMode: strings.TrimSpace(req.Runtime.AgentMode),
		},
		Permissions: coworkerYAMLPermissions{
			CLIPermission: perm,
		},
		Skills:       skills,
		CreatedBy:    strings.TrimSpace(meta.CreatedBy),
		OriginRoomID: strings.TrimSpace(meta.OriginRoomID),
		Ephemeral:    meta.Ephemeral,
	}

	yamlBytes, err := yaml.Marshal(&cfg)
	if err != nil {
		return protocol.CoworkerDetail{}, fmt.Errorf("marshal %s: %w", coworkerConfigFile, err)
	}

	if err := atomicWriteFile(filepath.Join(dir, coworkerConfigFile), yamlBytes, 0o600); err != nil {
		return protocol.CoworkerDetail{}, err
	}
	if err := atomicWriteFile(filepath.Join(dir, coworkerSoulFile), []byte(req.SoulMD), 0o600); err != nil {
		return protocol.CoworkerDetail{}, err
	}
	if err := atomicWriteFile(filepath.Join(dir, coworkerMemoryFile), []byte(req.MemoryMD), 0o600); err != nil {
		return protocol.CoworkerDetail{}, err
	}

	return r.loadCoworkerLocked(normScope, req.ID, dir)
}

// Update modifies an existing Coworker blueprint atomically on disk.
func (r *Roster) Update(req protocol.UpdateCoworkerRequest) (protocol.CoworkerDetail, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	normScope, dir, err := r.existingCoworkerDirLocked(req.ScopeRoot, req.ID)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}
	return r.updateCoworkerInDirLocked(normScope, dir, req)
}

func (r *Roster) updateCoworkerInDirLocked(normScope, dir string, req protocol.UpdateCoworkerRequest) (protocol.CoworkerDetail, error) {
	existing, err := r.loadCoworkerLocked(normScope, req.ID, dir)
	if err != nil {
		return protocol.CoworkerDetail{}, err
	}

	summary := existing.Summary
	if req.Name != nil {
		summary.Name = strings.TrimSpace(*req.Name)
	}
	if req.Title != nil {
		summary.Title = strings.TrimSpace(*req.Title)
	}
	if req.Avatar != nil {
		summary.Avatar = strings.TrimSpace(*req.Avatar)
	}
	if req.Color != nil {
		summary.Color = strings.TrimSpace(*req.Color)
	}
	if req.Description != nil {
		summary.Description = strings.TrimSpace(*req.Description)
	}
	if req.Runtime != nil {
		if rpcErr := guard.ValidateEffort(req.Runtime.Effort); rpcErr != nil {
			return protocol.CoworkerDetail{}, fmt.Errorf("%w: %s", ErrInvalidInput, rpcErr.Message)
		}
		summary.Runtime = protocol.CoworkerRuntimeSpec{
			CLI:       strings.TrimSpace(req.Runtime.CLI),
			Model:     strings.TrimSpace(req.Runtime.Model),
			Effort:    req.Runtime.Effort,
			AgentMode: strings.TrimSpace(req.Runtime.AgentMode),
		}
	}
	if req.Permissions != nil {
		perm, err := NormalizeCLIPermission(req.Permissions.CLIPermission)
		if err != nil {
			return protocol.CoworkerDetail{}, err
		}
		summary.Permissions.CLIPermission = perm
	}
	if req.Skills != nil {
		skills, err := validateAndSanitizeSkills(*req.Skills)
		if err != nil {
			return protocol.CoworkerDetail{}, err
		}
		summary.Skills = skills
	}
	if req.SoulMD != nil && len(*req.SoulMD) > MaxSoulFileBytes {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: soul_md exceeds %d bytes", ErrInvalidInput, MaxSoulFileBytes)
	}
	if req.MemoryMD != nil && len(*req.MemoryMD) > MaxMemoryFileBytes {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: memory_md exceeds %d bytes", ErrInvalidInput, MaxMemoryFileBytes)
	}

	if summary.Name == "" {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: name is required", ErrInvalidInput)
	}
	if summary.Runtime.CLI == "" {
		return protocol.CoworkerDetail{}, fmt.Errorf("%w: runtime.cli is required", ErrInvalidInput)
	}

	cfg := coworkerYAMLConfig{
		ID:          summary.ID,
		Name:        summary.Name,
		Title:       summary.Title,
		Avatar:      summary.Avatar,
		Color:       summary.Color,
		Description: summary.Description,
		Runtime: coworkerYAMLRuntime{
			CLI:       summary.Runtime.CLI,
			Model:     summary.Runtime.Model,
			Effort:    summary.Runtime.Effort,
			AgentMode: summary.Runtime.AgentMode,
		},
		Permissions: coworkerYAMLPermissions{
			CLIPermission: summary.Permissions.CLIPermission,
		},
		Skills:       summary.Skills,
		CreatedBy:    summary.CreatedBy,
		OriginRoomID: summary.OriginRoomID,
		Ephemeral:    summary.Ephemeral,
	}

	yamlBytes, err := yaml.Marshal(&cfg)
	if err != nil {
		return protocol.CoworkerDetail{}, fmt.Errorf("marshal %s: %w", coworkerConfigFile, err)
	}
	if err := atomicWriteFile(filepath.Join(dir, coworkerConfigFile), yamlBytes, 0o600); err != nil {
		return protocol.CoworkerDetail{}, err
	}
	if req.SoulMD != nil {
		if err := atomicWriteFile(filepath.Join(dir, coworkerSoulFile), []byte(*req.SoulMD), 0o600); err != nil {
			return protocol.CoworkerDetail{}, err
		}
	}
	if req.MemoryMD != nil {
		if err := atomicWriteFile(filepath.Join(dir, coworkerMemoryFile), []byte(*req.MemoryMD), 0o600); err != nil {
			return protocol.CoworkerDetail{}, err
		}
	}

	return r.loadCoworkerLocked(normScope, req.ID, dir)
}

// Delete removes a Coworker blueprint directory and any associated repo-local trust record.
func (r *Roster) Delete(scopeRoot, id string) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	normScope, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return err
	}
	if err := os.RemoveAll(dir); err != nil {
		return fmt.Errorf("delete coworker dir: %w", err)
	}
	if normScope != "" && r.store != nil {
		if err := r.store.DeleteCoworkerTrust(normScope, id); err != nil {
			return err
		}
	}
	return nil
}

// Trust grants or revokes Owner trust for a repo-local Coworker blueprint hash.
func (r *Roster) Trust(scopeRoot, id, expectedHash string, trusted bool) (protocol.CoworkerSummary, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	normScope, dir, err := r.CoworkerDir(scopeRoot, id)
	if err != nil {
		return protocol.CoworkerSummary{}, err
	}
	if normScope == "" {
		return protocol.CoworkerSummary{}, fmt.Errorf("%w: global coworkers are implicitly trusted; scope_root is required", ErrInvalidInput)
	}
	if r.store == nil {
		return protocol.CoworkerSummary{}, fmt.Errorf("coworker store is required for trust verification")
	}

	detail, err := r.loadCoworkerLocked(normScope, id, dir)
	if err != nil {
		return protocol.CoworkerSummary{}, err
	}
	if trusted {
		if detail.Summary.ValidationError != "" {
			return protocol.CoworkerSummary{}, fmt.Errorf("%w: cannot trust coworker with validation error: %s", ErrInvalidInput, detail.Summary.ValidationError)
		}
		trimmedHash := strings.TrimSpace(expectedHash)
		if trimmedHash == "" {
			return protocol.CoworkerSummary{}, fmt.Errorf("%w: config_hash is required when granting trust", ErrInvalidInput)
		}
		if detail.Summary.ConfigHash != trimmedHash {
			return protocol.CoworkerSummary{}, fmt.Errorf("%w: config_hash mismatch (expected %s, current %s)", ErrConflict, expectedHash, detail.Summary.ConfigHash)
		}
	}

	if err := r.store.SetCoworkerTrust(normScope, id, detail.Summary.ConfigHash, trusted); err != nil {
		return protocol.CoworkerSummary{}, err
	}

	updated, err := r.loadCoworkerLocked(normScope, id, dir)
	if err != nil {
		return protocol.CoworkerSummary{}, err
	}
	return updated.Summary, nil
}
