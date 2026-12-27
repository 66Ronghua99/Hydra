package secrets

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	claudeProfilesFileName    = "claude_profiles.json"
	claudeProfilesFileVersion = 1

	// OfficialClaudeProfileID is the immutable built-in default profile using
	// native Claude Code login (or optional ANTHROPIC_API_KEY from cli_env.json).
	OfficialClaudeProfileID   = "official"
	OfficialClaudeProfileName = "Official Claude Login"

	// MaxClaudeProfiles caps custom Claude Code provider profiles per machine.
	MaxClaudeProfiles = 32

	ClaudeAuthModeToken  = "auth_token"
	ClaudeAuthModeAPIKey = "api_key"
)

var (
	// ErrNotFound indicates the requested Claude provider profile ID does not exist.
	ErrNotFound = errors.New("claude provider profile not found")
	// ErrConflict indicates profile capacity limit or immutable built-in conflict.
	ErrConflict = errors.New("claude provider profile conflict")

	claudeProfileIDRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)
)

// BuiltInClaudePresets returns the 6 editable one-click provider presets.
func BuiltInClaudePresets() []protocol.ClaudeProviderPreset {
	return []protocol.ClaudeProviderPreset{
		{
			PresetID:                   "anthropic_api",
			Name:                       "Anthropic Official API",
			BaseURL:                    "https://api.anthropic.com",
			AuthMode:                   ClaudeAuthModeAPIKey,
			DisableNonessentialTraffic: false,
		},
		{
			PresetID:                   "minimax",
			Name:                       "MiniMax",
			BaseURL:                    "https://api.minimaxi.com/anthropic",
			AuthMode:                   ClaudeAuthModeToken,
			DisableNonessentialTraffic: true,
		},
		{
			PresetID:                   "qwen_dashscope",
			Name:                       "Qwen / DashScope",
			BaseURL:                    "https://dashscope.aliyuncs.com/apps/anthropic",
			AuthMode:                   ClaudeAuthModeToken,
			DisableNonessentialTraffic: true,
		},
		{
			PresetID:                   "kimi",
			Name:                       "Kimi for Coding",
			BaseURL:                    "https://api.kimi.com/coding",
			AuthMode:                   ClaudeAuthModeToken,
			DisableNonessentialTraffic: true,
		},
		{
			PresetID:                   "deepseek",
			Name:                       "DeepSeek",
			BaseURL:                    "https://api.deepseek.com/anthropic",
			AuthMode:                   ClaudeAuthModeToken,
			DisableNonessentialTraffic: true,
		},
		{
			PresetID:                   "custom",
			Name:                       "Custom Anthropic-Compatible",
			BaseURL:                    "",
			AuthMode:                   ClaudeAuthModeToken,
			DisableNonessentialTraffic: true,
		},
	}
}

type storedClaudeProfile struct {
	ID                         string `json:"id"`
	Name                       string `json:"name"`
	PresetID                   string `json:"preset_id,omitempty"`
	BaseURL                    string `json:"base_url"`
	AuthMode                   string `json:"auth_mode"`
	AuthToken                  string `json:"auth_token"`
	Model                      string `json:"model,omitempty"`
	SonnetModel                string `json:"sonnet_model,omitempty"`
	OpusModel                  string `json:"opus_model,omitempty"`
	HaikuModel                 string `json:"haiku_model,omitempty"`
	DisableNonessentialTraffic bool   `json:"disable_nonessential_traffic,omitempty"`
	UpdatedAt                  int64  `json:"updated_at"`
}

type claudeProfilesFile struct {
	Version         int                   `json:"version"`
	ActiveProfileID string                `json:"active_profile_id"`
	Profiles        []storedClaudeProfile `json:"profiles"`
}

// ClaudeProfilesStore manages non-invasive Claude Code provider profiles stored
// exclusively in <configDir>/secrets/claude_profiles.json (0700/0600, atomic write,
// symlink-rejected). It NEVER modifies ~/.claude/ or config.yaml.
type ClaudeProfilesStore struct {
	mu         sync.RWMutex
	secretsDir string
	filePath   string
	nowFn      func() time.Time
}

// NewClaudeProfilesStore constructs a store rooted at <configDir>/secrets/claude_profiles.json.
func NewClaudeProfilesStore(configDir string) *ClaudeProfilesStore {
	return NewClaudeProfilesStoreWithClock(configDir, nil)
}

// NewClaudeProfilesStoreWithClock constructs a store with an injectable clock for deterministic tests.
func NewClaudeProfilesStoreWithClock(configDir string, nowFn func() time.Time) *ClaudeProfilesStore {
	cleanDir := filepath.Clean(strings.TrimSpace(configDir))
	secretsDir := filepath.Join(cleanDir, secretsSubdirName)
	if nowFn == nil {
		nowFn = time.Now
	}
	return &ClaudeProfilesStore{
		secretsDir: secretsDir,
		filePath:   filepath.Join(secretsDir, claudeProfilesFileName),
		nowFn:      nowFn,
	}
}

// FilePath returns the path to claude_profiles.json.
func (s *ClaudeProfilesStore) FilePath() string {
	if s == nil {
		return ""
	}
	return s.filePath
}

// SecretsDir returns the path to the secrets directory.
func (s *ClaudeProfilesStore) SecretsDir() string {
	if s == nil {
		return ""
	}
	return s.secretsDir
}

// List returns the active profile ID, masked profile views (always starting with
// the built-in "official" profile), and built-in quick-fill presets.
func (s *ClaudeProfilesStore) List() (activeID string, profiles []protocol.ClaudeProviderProfileView, presets []protocol.ClaudeProviderPreset, err error) {
	if s == nil {
		return "", nil, nil, fmt.Errorf("claude profiles store is nil")
	}
	s.mu.RLock()
	doc, err := s.readLocked()
	s.mu.RUnlock()
	if err != nil {
		return "", nil, nil, err
	}
	active, views := buildProfileViews(doc)
	return active, views, BuiltInClaudePresets(), nil
}

// Upsert validates and atomically creates or updates a custom Claude provider profile.
// Plaintext auth tokens are never echoed in errors or returned views.
func (s *ClaudeProfilesStore) Upsert(req protocol.UpsertClaudeProfilePayload) (activeID string, item protocol.ClaudeProviderProfileView, all []protocol.ClaudeProviderProfileView, err error) {
	if s == nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("claude profiles store is nil")
	}

	name, err := validateProfileName(req.Name)
	if err != nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	baseURL, err := clidesc.ValidateClaudeBaseURL(req.BaseURL)
	if err != nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	authMode := strings.ToLower(strings.TrimSpace(req.AuthMode))
	if authMode == "" {
		authMode = ClaudeAuthModeToken
	}
	if authMode != ClaudeAuthModeToken && authMode != ClaudeAuthModeAPIKey {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: invalid auth_mode %q", ErrInvalidInput, req.AuthMode)
	}
	presetID := strings.ToLower(strings.TrimSpace(req.PresetID))
	if presetID != "" && !claudeProfileIDRE.MatchString(presetID) {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: invalid preset_id %q", ErrInvalidInput, req.PresetID)
	}

	model, err := validateOptionalModel(req.Model)
	if err != nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: model: %v", ErrInvalidInput, err)
	}
	sonnet, err := validateOptionalModel(req.SonnetModel)
	if err != nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: sonnet_model: %v", ErrInvalidInput, err)
	}
	opus, err := validateOptionalModel(req.OpusModel)
	if err != nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: opus_model: %v", ErrInvalidInput, err)
	}
	haiku, err := validateOptionalModel(req.HaikuModel)
	if err != nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: haiku_model: %v", ErrInvalidInput, err)
	}

	reqID := strings.ToLower(strings.TrimSpace(req.ID))
	if reqID == OfficialClaudeProfileID {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: built-in %q profile cannot be modified", ErrInvalidInput, OfficialClaudeProfileID)
	}
	if reqID != "" && !claudeProfileIDRE.MatchString(reqID) {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: invalid profile id %q", ErrInvalidInput, req.ID)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	doc, err := s.readLocked()
	if err != nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, err
	}

	id := reqID
	if id == "" {
		id = allocateUniqueSlug(name, doc.Profiles)
	}

	existingIdx := -1
	for i := range doc.Profiles {
		if doc.Profiles[i].ID == id {
			existingIdx = i
			break
		}
	}

	if existingIdx < 0 && len(doc.Profiles) >= MaxClaudeProfiles {
		return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: maximum of %d custom claude profiles reached", ErrConflict, MaxClaudeProfiles)
	}

	var token string
	if strings.TrimSpace(req.AuthToken) == "" {
		if existingIdx >= 0 && req.PreserveToken && doc.Profiles[existingIdx].AuthToken != "" {
			token = doc.Profiles[existingIdx].AuthToken
		} else {
			return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: auth_token is required", ErrInvalidInput)
		}
	} else {
		token, err = clidesc.NormalizeAndValidateAPIKeyValue(req.AuthToken)
		if err != nil {
			return "", protocol.ClaudeProviderProfileView{}, nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
		}
	}

	rec := storedClaudeProfile{
		ID:                         id,
		Name:                       name,
		PresetID:                   presetID,
		BaseURL:                    baseURL,
		AuthMode:                   authMode,
		AuthToken:                  token,
		Model:                      model,
		SonnetModel:                sonnet,
		OpusModel:                  opus,
		HaikuModel:                 haiku,
		DisableNonessentialTraffic: req.DisableNonessentialTraffic,
		UpdatedAt:                  s.nowFn().Unix(),
	}
	if existingIdx >= 0 {
		doc.Profiles[existingIdx] = rec
	} else {
		doc.Profiles = append(doc.Profiles, rec)
	}
	if req.Activate {
		doc.ActiveProfileID = id
	}
	if doc.ActiveProfileID == "" {
		doc.ActiveProfileID = OfficialClaudeProfileID
	}

	if err := s.writeLocked(doc); err != nil {
		return "", protocol.ClaudeProviderProfileView{}, nil, err
	}

	active, views := buildProfileViews(doc)
	var updatedView protocol.ClaudeProviderProfileView
	for _, v := range views {
		if v.ID == id {
			updatedView = v
			break
		}
	}
	return active, updatedView, views, nil
}

// Delete removes a custom profile. Deleting the currently active profile
// automatically falls back to "official". Built-in "official" cannot be deleted.
func (s *ClaudeProfilesStore) Delete(id string) (activeID string, all []protocol.ClaudeProviderProfileView, err error) {
	if s == nil {
		return "", nil, fmt.Errorf("claude profiles store is nil")
	}
	normID := strings.ToLower(strings.TrimSpace(id))
	if normID == "" {
		return "", nil, fmt.Errorf("%w: profile id is required", ErrInvalidInput)
	}
	if normID == OfficialClaudeProfileID {
		return "", nil, fmt.Errorf("%w: built-in %q profile cannot be deleted", ErrInvalidInput, OfficialClaudeProfileID)
	}
	if !claudeProfileIDRE.MatchString(normID) {
		return "", nil, fmt.Errorf("%w: invalid profile id %q", ErrInvalidInput, id)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	doc, err := s.readLocked()
	if err != nil {
		return "", nil, err
	}

	foundIdx := -1
	for i := range doc.Profiles {
		if doc.Profiles[i].ID == normID {
			foundIdx = i
			break
		}
	}
	if foundIdx < 0 {
		return "", nil, fmt.Errorf("%w: %q", ErrNotFound, normID)
	}

	doc.Profiles = append(doc.Profiles[:foundIdx], doc.Profiles[foundIdx+1:]...)
	if doc.ActiveProfileID == normID {
		doc.ActiveProfileID = OfficialClaudeProfileID
	}

	if err := s.writeLocked(doc); err != nil {
		return "", nil, err
	}
	active, views := buildProfileViews(doc)
	return active, views, nil
}

// Activate switches the active Claude Code provider profile to "official" or
// an existing custom profile ID.
func (s *ClaudeProfilesStore) Activate(id string) (activeID string, all []protocol.ClaudeProviderProfileView, err error) {
	if s == nil {
		return "", nil, fmt.Errorf("claude profiles store is nil")
	}
	normID := strings.ToLower(strings.TrimSpace(id))
	if normID == "" {
		return "", nil, fmt.Errorf("%w: profile id is required", ErrInvalidInput)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	doc, err := s.readLocked()
	if err != nil {
		return "", nil, err
	}

	if normID != OfficialClaudeProfileID {
		if !claudeProfileIDRE.MatchString(normID) {
			return "", nil, fmt.Errorf("%w: invalid profile id %q", ErrInvalidInput, id)
		}
		found := false
		for i := range doc.Profiles {
			if doc.Profiles[i].ID == normID {
				found = true
				break
			}
		}
		if !found {
			return "", nil, fmt.Errorf("%w: %q", ErrNotFound, normID)
		}
	}

	doc.ActiveProfileID = normID
	if err := s.writeLocked(doc); err != nil {
		return "", nil, err
	}
	active, views := buildProfileViews(doc)
	return active, views, nil
}

// EnvForClaude returns the anti-conflict environment overrides for spawning the
// `claude` CLI process ONLY:
//   - When active profile is "official" (or profiles file absent/unreadable):
//     returns apiKeyStore.EnvForCLI("claude") (at most ANTHROPIC_API_KEY if configured).
//   - When a custom/third-party profile is active:
//     returns ONLY the active profile's env vars (ANTHROPIC_BASE_URL,
//     ANTHROPIC_AUTH_TOKEN or ANTHROPIC_API_KEY, optional model overrides,
//     and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1) and suppresses
//     cli_env.json's ANTHROPIC_API_KEY to prevent dual-auth conflicts.
func (s *ClaudeProfilesStore) EnvForClaude(apiKeyStore *Store) []string {
	if s == nil {
		if apiKeyStore != nil {
			return apiKeyStore.EnvForCLI("claude")
		}
		return nil
	}
	s.mu.RLock()
	doc, err := s.readLocked()
	s.mu.RUnlock()
	if err != nil {
		// Fail closed on unsafe symlink/corrupt store: do not leak arbitrary env.
		return nil
	}

	activeID := doc.ActiveProfileID
	if activeID == "" || activeID == OfficialClaudeProfileID {
		if apiKeyStore != nil {
			return apiKeyStore.EnvForCLI("claude")
		}
		return nil
	}

	var active *storedClaudeProfile
	for i := range doc.Profiles {
		if doc.Profiles[i].ID == activeID {
			cp := doc.Profiles[i]
			active = &cp
			break
		}
	}
	if active == nil {
		if apiKeyStore != nil {
			return apiKeyStore.EnvForCLI("claude")
		}
		return nil
	}

	if _, err := clidesc.ValidateClaudeBaseURL(active.BaseURL); err != nil {
		return nil
	}
	if err := clidesc.ValidateAPIKeyEnvValue(active.AuthToken); err != nil {
		return nil
	}

	out := make([]string, 0, 7)
	out = append(out, "ANTHROPIC_BASE_URL="+active.BaseURL)
	if active.AuthMode == ClaudeAuthModeAPIKey {
		out = append(out, "ANTHROPIC_API_KEY="+active.AuthToken)
	} else {
		out = append(out, "ANTHROPIC_AUTH_TOKEN="+active.AuthToken)
	}
	if active.Model != "" && clidesc.ValidateClaudeModelName(active.Model) == nil {
		out = append(out, "ANTHROPIC_MODEL="+active.Model)
	}
	if active.SonnetModel != "" && clidesc.ValidateClaudeModelName(active.SonnetModel) == nil {
		out = append(out, "ANTHROPIC_DEFAULT_SONNET_MODEL="+active.SonnetModel)
	}
	if active.OpusModel != "" && clidesc.ValidateClaudeModelName(active.OpusModel) == nil {
		out = append(out, "ANTHROPIC_DEFAULT_OPUS_MODEL="+active.OpusModel)
	}
	if active.HaikuModel != "" && clidesc.ValidateClaudeModelName(active.HaikuModel) == nil {
		out = append(out, "ANTHROPIC_DEFAULT_HAIKU_MODEL="+active.HaikuModel)
	}
	if active.DisableNonessentialTraffic {
		out = append(out, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1")
	}
	return out
}

func buildProfileViews(doc claudeProfilesFile) (string, []protocol.ClaudeProviderProfileView) {
	activeID := doc.ActiveProfileID
	if activeID == "" {
		activeID = OfficialClaudeProfileID
	}
	foundCustom := false
	for _, p := range doc.Profiles {
		if p.ID == activeID {
			foundCustom = true
			break
		}
	}
	if activeID != OfficialClaudeProfileID && !foundCustom {
		activeID = OfficialClaudeProfileID
	}

	views := make([]protocol.ClaudeProviderProfileView, 0, len(doc.Profiles)+1)
	views = append(views, protocol.ClaudeProviderProfileView{
		ID:      OfficialClaudeProfileID,
		Name:    OfficialClaudeProfileName,
		BuiltIn: true,
		Active:  activeID == OfficialClaudeProfileID,
	})
	for _, p := range doc.Profiles {
		views = append(views, protocol.ClaudeProviderProfileView{
			ID:                         p.ID,
			Name:                       p.Name,
			PresetID:                   p.PresetID,
			BuiltIn:                    false,
			Active:                     activeID == p.ID,
			BaseURL:                    p.BaseURL,
			AuthMode:                   p.AuthMode,
			HasToken:                   strings.TrimSpace(p.AuthToken) != "",
			TokenMasked:                MaskAPIKey(p.AuthToken),
			Model:                      p.Model,
			SonnetModel:                p.SonnetModel,
			OpusModel:                  p.OpusModel,
			HaikuModel:                 p.HaikuModel,
			DisableNonessentialTraffic: p.DisableNonessentialTraffic,
			UpdatedAt:                  p.UpdatedAt,
		})
	}
	return activeID, views
}

func validateProfileName(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	n := utf8.RuneCountInString(trimmed)
	if n < 1 || n > 64 {
		return "", fmt.Errorf("name must be between 1 and 64 characters")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("name must not contain control characters")
		}
	}
	return trimmed, nil
}

func validateOptionalModel(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if err := clidesc.ValidateClaudeModelName(trimmed); err != nil {
		return "", err
	}
	return trimmed, nil
}

func allocateUniqueSlug(name string, existing []storedClaudeProfile) string {
	var b strings.Builder
	prevDash := false
	for _, r := range strings.ToLower(name) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9'):
			b.WriteRune(r)
			prevDash = false
		case r == '_' || r == '-':
			if b.Len() > 0 && !prevDash {
				b.WriteRune(r)
				prevDash = true
			}
		default:
			if b.Len() > 0 && !prevDash {
				b.WriteByte('-')
				prevDash = true
			}
		}
		if b.Len() >= 40 {
			break
		}
	}
	base := strings.TrimRight(b.String(), "-_")
	if base == "" || base == OfficialClaudeProfileID || !claudeProfileIDRE.MatchString(base) {
		base = "profile"
	}
	used := make(map[string]struct{}, len(existing)+1)
	used[OfficialClaudeProfileID] = struct{}{}
	for _, p := range existing {
		used[p.ID] = struct{}{}
	}
	if _, exists := used[base]; !exists {
		return base
	}
	for i := 2; i < 1000; i++ {
		cand := fmt.Sprintf("%s-%d", base, i)
		if len(cand) > 48 {
			cand = fmt.Sprintf("%s-%d", base[:48-len(fmt.Sprintf("-%d", i))], i)
		}
		if _, exists := used[cand]; !exists {
			return cand
		}
	}
	return fmt.Sprintf("profile-%d", time.Now().UnixNano()%1000000)
}

func (s *ClaudeProfilesStore) checkPathsSafeLocked() error {
	if info, err := os.Lstat(s.secretsDir); err == nil {
		if fssec.IsReparseOrSymlink(info) || !info.IsDir() {
			return fmt.Errorf("%w: secrets directory must be a real directory", ErrUnsafeSecretPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect secrets directory: %w", err)
	}

	if finfo, err := os.Lstat(s.filePath); err == nil {
		if fssec.IsReparseOrSymlink(finfo) || !finfo.Mode().IsRegular() {
			return fmt.Errorf("%w: claude_profiles.json must be a regular file", ErrUnsafeSecretPath)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("inspect claude profiles file: %w", err)
	}
	return nil
}

func (s *ClaudeProfilesStore) readLocked() (claudeProfilesFile, error) {
	if err := s.checkPathsSafeLocked(); err != nil {
		return claudeProfilesFile{}, err
	}
	raw, err := os.ReadFile(s.filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return claudeProfilesFile{
				Version:         claudeProfilesFileVersion,
				ActiveProfileID: OfficialClaudeProfileID,
			}, nil
		}
		return claudeProfilesFile{}, fmt.Errorf("read claude profiles store: %w", err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return claudeProfilesFile{
			Version:         claudeProfilesFileVersion,
			ActiveProfileID: OfficialClaudeProfileID,
		}, nil
	}
	var doc claudeProfilesFile
	if err := json.Unmarshal(raw, &doc); err != nil {
		return claudeProfilesFile{}, fmt.Errorf("parse claude profiles store: invalid json")
	}
	if doc.ActiveProfileID == "" {
		doc.ActiveProfileID = OfficialClaudeProfileID
	}
	return doc, nil
}

func (s *ClaudeProfilesStore) writeLocked(doc claudeProfilesFile) error {
	if err := s.checkPathsSafeLocked(); err != nil {
		return err
	}
	if err := fssec.EnsurePrivateDir(s.secretsDir); err != nil {
		return fmt.Errorf("prepare secrets directory: %w", err)
	}
	if err := s.checkPathsSafeLocked(); err != nil {
		return err
	}
	doc.Version = claudeProfilesFileVersion
	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("encode claude profiles store: %w", err)
	}
	data = append(data, '\n')
	if err := fssec.WriteFileAtomic(s.filePath, data, 0o600); err != nil {
		return fmt.Errorf("write claude profiles store: %w", err)
	}
	return nil
}
