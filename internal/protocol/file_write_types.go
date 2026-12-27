package protocol

// Controlled File Editing & File Tree Management signed write payloads and responses.
// All 5 write actions require an Owner Ed25519 SignedWriteEnvelope verified locally
// by agent-server's ControlGuard and are hard-blocked under ModeReadOnly or Workroom ro mounts.

type FileWriteRequest struct {
	ProjectPath    string `json:"project_path"`
	Path           string `json:"path"`
	Content        string `json:"content"`
	ExpectedSHA256 string `json:"expected_sha256"`
	WorkroomID     string `json:"workroom_id,omitempty"`
}

type FileWriteResponse struct {
	Path       string `json:"path"`
	SHA256     string `json:"sha256"`
	SizeBytes  int64  `json:"size_bytes"`
	ModifiedAt int64  `json:"modified_at"`
}

type FileCreateRequest struct {
	ProjectPath string `json:"project_path"`
	Path        string `json:"path"`
	Content     string `json:"content"`
	WorkroomID  string `json:"workroom_id,omitempty"`
}

type FileCreateResponse struct {
	Path       string `json:"path"`
	SHA256     string `json:"sha256"`
	SizeBytes  int64  `json:"size_bytes"`
	ModifiedAt int64  `json:"modified_at"`
}

type FileMkdirRequest struct {
	ProjectPath string `json:"project_path"`
	Path        string `json:"path"`
	WorkroomID  string `json:"workroom_id,omitempty"`
}

type FileMkdirResponse struct {
	Path string `json:"path"`
}

type FileRenameRequest struct {
	ProjectPath string `json:"project_path"`
	FromPath    string `json:"from_path"`
	ToPath      string `json:"to_path"`
	WorkroomID  string `json:"workroom_id,omitempty"`
}

type FileRenameResponse struct {
	FromPath string `json:"from_path"`
	ToPath   string `json:"to_path"`
}

type FileDeleteRequest struct {
	ProjectPath string `json:"project_path"`
	Path        string `json:"path"`
	Recursive   bool   `json:"recursive,omitempty"`
	WorkroomID  string `json:"workroom_id,omitempty"`
}

type FileDeleteResponse struct {
	Path         string `json:"path"`
	DeletedCount int    `json:"deleted_count"`
}
